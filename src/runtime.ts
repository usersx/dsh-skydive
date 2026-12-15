import { randomUUID } from 'node:crypto'
import { action, expected, type Action, type Kind } from './actions.ts'

export type Observation = Readonly<{
  window: string
  revision: string
  value: string
}>

export interface Target {
  readonly kind: Kind
  observe(signal: AbortSignal): Promise<Observation>
  // Compare the live window and revision again in the executor, as close as
  // possible to the write. A successful dispatch still needs a readback.
  apply(before: Observation, proposal: Action, signal: AbortSignal): Promise<void>
}

export type Ticket = Readonly<{ id: string; action: Action; window: string }>
export type Outcome = 'blocked' | 'verified' | 'unknown'
type Request = { abort: AbortController; before: Observation; ticket?: Ticket; expires: number }

export function same(a: Observation, b: Observation) {
  return a.window === b.window && a.revision === b.revision && a.value === b.value
}

// Single writer per target. Dispatch consumes a ticket synchronously, before
// waiting on approval or native observations. No action is automatically retried.
export class Controller {
  readonly #target: Target
  #current?: Request
  #writing = false
  #unknown = false

  constructor(target: Target) {
    this.#target = target
  }

  stop() {
    const previous = this.#current
    this.#current = undefined
    previous?.abort.abort()
  }

  async propose(infer: (signal: AbortSignal) => Promise<Action>): Promise<Ticket> {
    this.stop()
    if (this.#unknown) throw Error('reconcile_required')
    if (this.#writing) throw Error('write_pending')
    const abort = new AbortController()
    const req: Request = {
      abort,
      before: { window: '', revision: '', value: '' },
      expires: 0,
    }
    this.#current = req
    try {
      const initial = await this.#target.observe(abort.signal)
      abort.signal.throwIfAborted()
      req.before = Object.freeze({ ...initial })
      const intent = action.parse(await infer(abort.signal))
      abort.signal.throwIfAborted()
      if (intent.kind !== this.#target.kind) throw Error('wrong_target')
      req.expires = performance.now() + 30_000
      req.ticket = Object.freeze({
        id: randomUUID(),
        action: Object.freeze(intent),
        window: initial.window,
      })
      return req.ticket
    } catch (err) {
      if (this.#current === req) this.stop()
      throw err
    }
  }

  async approve(id: string, approved: boolean | Promise<boolean>): Promise<Outcome> {
    const req = this.#current
    const ticket = req?.ticket
    if (!req || !ticket || id !== ticket.id || this.#writing || this.#unknown) return 'blocked'
    req.ticket = undefined
    const signal = req.abort.signal
    let sent = false
    try {
      if ((await approved) !== true || signal.aborted || performance.now() >= req.expires)
        return 'blocked'
      const latest = await this.#target.observe(signal)
      if (!same(req.before, latest) || signal.aborted || performance.now() >= req.expires)
        return 'blocked'
      this.#writing = sent = true
      await this.#target.apply(req.before, ticket.action, signal)
      signal.throwIfAborted()
      const after = await this.#target.observe(signal)
      if (
        !signal.aborted &&
        after.window === req.before.window &&
        after.value === expected(ticket.action)
      ) {
        return 'verified'
      }
    } catch {
      if (!sent) return 'blocked'
    } finally {
      if (sent) this.#writing = false
      if (this.#current === req) this.stop()
    }
    this.#unknown = true
    return 'unknown'
  }

  // After an ambiguous write, require a deliberate read and a new proposal.
  async reconcile(): Promise<Observation> {
    if (this.#writing) throw Error('write_pending')
    this.stop()
    const result = await this.#target.observe(AbortSignal.timeout(5000))
    this.#unknown = false
    return result
  }
}

export class LocalWindow implements Target {
  readonly kind: Kind
  readonly window: string
  #revision = 0
  #value = ''
  constructor(kind: Kind, window = 'A') {
    this.kind = kind
    this.window = window
  }
  edit(value: string) {
    this.#value = value
    this.#revision++
  }
  get value() {
    return this.#value
  }
  async observe(signal: AbortSignal) {
    signal.throwIfAborted()
    return { window: this.window, revision: String(this.#revision), value: this.#value }
  }
  async apply(before: Observation, proposal: Action, signal: AbortSignal) {
    signal.throwIfAborted()
    if (
      before.window !== this.window ||
      before.revision !== String(this.#revision) ||
      proposal.kind !== this.kind
    )
      throw Error('target_changed')
    this.edit(expected(proposal))
  }
}
