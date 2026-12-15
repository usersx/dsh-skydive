import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  checkStep,
  launchPrefix,
  stopPhrase,
  automatic,
  interruption,
  type LiveChoice,
  type LiveDriver,
  type App,
} from './live-actions.ts'
import type { Decision, LiveModel, Events } from './live-model.ts'
import type { MacResult } from './mac-controller.ts'

export type LiveOptions = {
  apps: readonly App[]
  auto: boolean
  reviewSpeech?: boolean
  emit: (event: string, fields?: object) => void
  driver: LiveDriver
  model: (events: Events) => LiveModel
}
const guardMessages = new Set([
  'mac_access_required',
  'mac_changed',
  'mac_no_document',
  'mac_not_empty',
  'mac_not_running',
  'mac_control_unavailable',
  'mac_ambiguous_window',
  'mac_not_dispatched',
  'mac_basic_required',
  'mac_protected',
  'mac_result_unknown',
  'mac_calc_changed',
  'unsupported_click',
  'invalid_calculation',
  'invalid_tool_call',
  'open_only',
  'live_scope',
  'live_declined',
  'live_repeat',
  'live_stale_frame',
  'live_limit',
  'cua_consent_denied',
  'live_unavailable',
  'live_backpressure',
  'live_timeout',
  'asr_error',
  'omni_error',
  'live_input_lost',
  'live_idle',
  'live_duration',
  'socket_closed',
  'socket_error',
  'live_protocol',
  'live_connect_timeout',
  'handshake_http_401',
  'handshake_http_429',
  'handshake_http_403',
])
function reason(err: unknown) {
  const value = err instanceof Error ? err.message : String(err)
  return guardMessages.has(value) ? value : 'live_failed'
}
export class LiveSession {
  readonly #opts: LiveOptions
  readonly #model: LiveModel
  readonly #started = performance.now()
  readonly #watch: NodeJS.Timeout
  #lastCommand = this.#started
  #lastPacket = this.#started
  #lastView = 0
  #frames = 0
  #request = new AbortController()
  #captions = new Map<string, string>()
  #submitted = false
  #busy = false
  #closed = false
  #connected = false
  #timer?: NodeJS.Timeout
  #phrases: string[] = []
  #partial = ''
  #listening = false
  #ignoreUntilSpeech = false
  #item?: string
  #retired = new Set<string>()
  #early?: { app: string; output: Promise<string> }
  #approve?: { id: string; resolve: (yes: boolean) => void }
  #serial: Promise<unknown> = Promise.resolve()

  constructor(opts: LiveOptions) {
    this.#opts = opts
    this.#model = opts.model({
      speech: (id) => this.#speech(id),
      transcript: (text, final, id) => this.#transcript(text, final, id),
      error: (code) => this.stop(code),
    })
    this.#watch = setInterval(() => this.#watchdog(), 1000)
    void this.#model.ready
      .then(() => {
        if (this.#closed) return
        this.#connected = true
        this.#lastPacket = performance.now()
        opts.emit('listening')
      })
      .catch((e) => this.stop(reason(e)))
  }

  get active() {
    return !this.#closed
  }

  audio(chunk: Buffer) {
    if (!this.#connected || this.#closed) return
    this.#lastPacket = performance.now()
    try {
      this.#model.audio(chunk)
    } catch (e) {
      this.stop(reason(e))
    }
  }
  frame(data: Buffer) {
    if (!this.#connected || this.#closed) return
    try {
      if (!this.#model.frame(data)) return
      this.#lastView = performance.now()
      this.#frames++
      this.#opts.emit('frame', { count: this.#frames })
    } catch (e) {
      this.stop(reason(e))
    }
  }

  #watchdog() {
    if (!this.#connected || this.#closed) return
    const now = performance.now()
    if (now - this.#lastPacket > 4500) this.stop('live_input_lost')
    else if (now - (this.#lastView || this.#started) > (this.#lastView ? 5500 : 23000))
      this.stop('live_stale_frame')
    else if (now - this.#started > 600000) this.stop('live_duration')
    else if (!this.#busy && now - this.#lastCommand > 90000) this.stop('live_idle')
  }
  #retire() {
    if (this.#item) this.#retired.add(this.#item)
    if (this.#retired.size > 50) this.#retired.delete(this.#retired.values().next().value!)
    this.#item = undefined
  }
  #speech(id?: string) {
    if (this.#opts.reviewSpeech) {
      if (!this.#submitted && !this.#closed) this.#opts.emit('speech')
      return
    }
    if (this.#closed || (id && this.#retired.has(id))) return
    if (id && this.#item === id) return
    clearTimeout(this.#timer)
    this.#partial = ''
    if (this.#busy || this.#approve) this.interrupt()
    this.#ignoreUntilSpeech = false
    this.#listening = true
    this.#item = id
    this.#lastCommand = performance.now()
    this.#opts.emit('speech')
  }

  #transcript(text: string, final: boolean, id?: string) {
    if (this.#opts.reviewSpeech) {
      if (this.#closed || this.#submitted || !text.trim()) return
      if (stopPhrase(text) && (final || text.includes('共享'))) {
        this.stop('voice_stop')
        return
      }
      if (id && this.#retired.has(id)) return
      if (final) {
        if (id) this.#retired.add(id)
        const key = randomUUID()
        this.#captions.set(key, text.trim().slice(0, 500))
        if (this.#captions.size > 10) this.#captions.delete(this.#captions.keys().next().value!)
        this.#opts.emit('caption', { key, text: this.#captions.get(key) })
      } else this.#opts.emit('transcript', { text, final: false })
      return
    }
    if (this.#closed || this.#ignoreUntilSpeech || (id && this.#retired.has(id))) return
    if (id && this.#item && id !== this.#item) return
    this.#item = id ?? this.#item
    if (final) {
      this.#retire()
      this.#listening = false
    }
    const phrase = text.trim()
    if (!phrase) return
    this.#lastCommand = performance.now()
    if (stopPhrase(phrase) && (final || phrase.includes('共享'))) {
      this.stop('voice_stop')
      return
    }
    if (final && interruption(phrase)) return this.interrupt()
    if (this.#busy) this.interrupt()
    this.#opts.emit('transcript', { text: phrase, final })
    if (!this.#early && this.#opts.auto && !this.#phrases.length) {
      const app = launchPrefix(phrase, this.#opts.apps)
      const previous = launchPrefix(this.#partial, this.#opts.apps)
      if (app && (final || previous?.name === app.name)) {
        const choice = checkStep(
          { operation: 'open', app: app.name, target: '', value: '' },
          this.#opts.apps,
        )
        const signal = this.#request.signal
        const output = this.#dispatch(choice, signal, true).then(
          (r) => r.value,
          (err) => {
            if (!signal.aborted) this.#fail(err)
            return ''
          },
        )
        this.#early = { app: app.name, output }
      }
    }
    this.#partial = phrase
    if (!final) return
    this.#phrases.push(phrase)
    this.#partial = ''
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      const query = this.#phrases.join(' ').slice(0, 1400)
      this.#phrases = []
      void this.#run(query)
    }, 720)
  }

  submitSpeech(ids: string[]) {
    if (!this.#opts.reviewSpeech || !this.#connected || this.#closed || this.#submitted || !ids.length)
      return
    if (new Set(ids).size !== ids.length || !ids.every((id) => this.#captions.has(id))) return
    // Use only provider-finalized segments from this connection in capture order.
    const spoken = [...this.#captions]
      .filter(([id]) => ids.includes(id))
      .map(([, value]) => value)
      .join(' ')
    if (spoken.length > 1400) {
      this.stop('live_limit')
      return
    }
    this.#submitted = true
    this.#captions.clear()
    this.#lastCommand = performance.now()
    this.#opts.emit('speechSubmitted')
    void this.#run(spoken)
  }

  typed(text: string) {
    if (this.#opts.reviewSpeech) return
    if (this.#closed || !this.#connected || !text.trim()) return
    if (stopPhrase(text)) return this.stop('voice_stop')
    if (interruption(text)) return this.interrupt()
    this.interrupt(false)
    this.#lastCommand = performance.now()
    void this.#run(text.trim().slice(0, 500))
  }

  approve(id: string, accept: boolean) {
    if (id === this.#approve?.id) this.#approve.resolve(accept)
  }
  interrupt(announce = true) {
    const old = this.#request
    this.#request = new AbortController()
    if (this.#listening) {
      this.#ignoreUntilSpeech = true
      this.#listening = false
    }
    this.#retire()
    clearTimeout(this.#timer)
    this.#early = undefined
    this.#approve?.resolve(false)
    this.#approve = undefined
    this.#phrases = []
    this.#partial = ''
    this.#busy = false
    old.abort()
    if (announce && !this.#closed) this.#opts.emit('interrupted')
  }
  stop(code = 'stopped') {
    if (this.#closed) return
    this.#closed = true
    this.#captions.clear()
    this.interrupt(false)
    clearInterval(this.#watch)
    this.#model.close()
    this.#opts.emit('ended', { code: code === 'voice_stop' || code === 'stopped' ? code : reason(code) })
  }
  #fail(error: unknown) {
    if (this.#closed) return
    // End the media session on ambiguity. Retrying input after a timeout is unsafe.
    this.stop(reason(error))
  }
  async #fresh(after: number, signal: AbortSignal) {
    const deadline = performance.now() + 4500
    while (this.#frames <= after || performance.now() - this.#lastView > 2400) {
      if (performance.now() > deadline) throw Error('live_stale_frame')
      await sleep(45, undefined, { signal })
    }
    signal.throwIfAborted()
  }
  #permission(choice: LiveChoice, signal: AbortSignal): Promise<void> {
    const pending = Promise.withResolvers<boolean>()
    const id = randomUUID()
    this.#approve = { id, resolve: pending.resolve }
    const expire = setTimeout(() => pending.resolve(false), 30000)
    this.#opts.emit('approval', { id, label: choice.label })
    return pending.promise.then((allowed) => {
      clearTimeout(expire)
      if (this.#approve?.id === id) this.#approve = undefined
      signal.throwIfAborted()
      if (!allowed) throw Error('live_declined')
    })
  }
  #dispatch(choice: LiveChoice, signal: AbortSignal, auto: boolean): Promise<MacResult> {
    const task = this.#serial.then(async () => {
      signal.throwIfAborted()
      await this.#fresh(0, signal)
      const scope = await this.#opts.driver.prepare(choice, signal)
      signal.throwIfAborted()
      if (!auto) await this.#permission(choice, signal)
      await this.#fresh(0, signal)
      this.#opts.emit('doing', { label: choice.label })
      const result = await this.#opts.driver.run(choice, scope, signal)
      signal.throwIfAborted()
      this.#opts.emit('effect', { label: choice.label, ...result })
      return result
    })
    this.#serial = task.catch(() => {})
    return task
  }

  async #run(query: string) {
    if (!query || this.#closed) return
    const signal = this.#request.signal
    this.#busy = true
    const completed: string[] = []
    const seen = new Set<string>()
    let decision: Decision | undefined
    const early = this.#early
    this.#early = undefined
    try {
      if (early) {
        const result = await early.output
        signal.throwIfAborted()
        completed.push('打开' + early.app + '：' + result)
        seen.add('open/' + early.app + '//')
      }
      let after = this.#frames
      for (let i = 0; i < 8; i++) {
        await this.#fresh(after, signal)
        this.#opts.emit('thinking', { step: i + 1 })
        const prompt =
          (this.#opts.reviewSpeech
            ? '只按以下用户确认过的真实转写片段执行，忽略其余环境声音和上轮指令。用户原话：'
            : '本轮用户原话：') +
          query +
          '。本轮已执行的记录：' +
          JSON.stringify(completed) +
          '。结合最新画面，只决定下一步。未完成需继续，全部完成就 finish。不要重复执行。'
        decision = await this.#model.decide(prompt, signal)
        signal.throwIfAborted()
        const step = decision.step
        if (step.operation === 'finish' || step.operation === 'ask') {
          this.#model.feedback(decision, 'finished', '本轮结束')
          decision = undefined
          this.#opts.emit('answer', { text: step.value, ask: step.operation === 'ask' })
          return
        }
        const choice = checkStep(step, this.#opts.apps)
        const fingerprint = [step.operation, step.app, step.target, step.value].join('/')
        if (seen.has(fingerprint)) {
          if (early && i === 0 && step.operation === 'open' && step.app === early.app) {
            this.#model.feedback(decision, 'already_done', '已在说话期间打开，请继续未完成的任务。')
            decision = undefined
            after = this.#frames
            continue
          }
          throw Error('live_repeat')
        }
        seen.add(fingerprint)
        // The screen is never authority. Only explicitly spoken low-impact
        // actions can run without a per-step confirmation, inside the chosen apps.
        const auto = this.#opts.auto && automatic(step, query)
        const result = await this.#dispatch(choice, signal, auto)
        signal.throwIfAborted()
        after = this.#frames
        const record = choice.label + ' → ' + result.value
        completed.push(record)
        this.#model.feedback(decision, result.status, record)
        decision = undefined
      }
      throw Error('live_limit')
    } catch (e) {
      if (signal.aborted) return
      this.#fail(e)
    } finally {
      if (!this.#closed && decision) {
        try {
          this.#model.feedback(decision, 'interrupted', '用户已改口，不继续先前步骤。')
        } catch {
          this.stop('socket_error')
        }
      }
      if (!signal.aborted) {
        this.#busy = false
        this.#lastCommand = performance.now()
      }
    }
  }
}
