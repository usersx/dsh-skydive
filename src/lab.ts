import { LiveSession } from './live.ts'
import { openLive } from './live-model.ts'
import { catalog, type App } from './live-actions.ts'
import { MacController } from './mac-controller.ts'
import { localMac, appNames } from './mac-actions.ts'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { WebSocketServer, WebSocket } from 'ws'
import { z } from 'zod'
import { action, expected, preview, type Kind, type Action } from './actions.ts'
import { Controller, LocalWindow, type Ticket } from './runtime.ts'
import { CuaConnection, type Consent } from './cua.ts'
import { connectQwen, RealtimeTurn } from './qwen.ts'

const liveRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('live.catalog') }),
  z.strictObject({
    type: z.literal('live.start'),
    apps: z.array(z.string().min(1).max(64)).min(1).max(6),
    auto: z.boolean(),
    reviewSpeech: z.boolean().optional(),
    share: z.literal(true),
  }),
  z.strictObject({
    type: z.literal('live.submitSpeech'),
    ids: z.array(z.string().uuid()).min(1).max(10),
  }),
  z.strictObject({ type: z.literal('live.stop') }),
  z.strictObject({ type: z.literal('live.interrupt') }),
  z.strictObject({ type: z.literal('live.text'), text: z.string().trim().min(1).max(500) }),
  z.strictObject({ type: z.literal('live.approve'), id: z.string().uuid(), accept: z.boolean() }),
  z.strictObject({ type: z.literal('live.frame'), jpeg: z.string().min(4).max(670000).base64() }),
])

const request = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('plan'),
    kind: z.enum(['multiply', 'draft', 'mac']),
    generation: z.number().int().min(1),
    withFrame: z.boolean().optional(),
    source: z.enum(['local', 'text', 'voice']),
    text: z.string().trim().max(512),
  }),
  z.strictObject({ type: z.literal('stop') }),
  z.strictObject({ type: z.literal('frame'), jpeg: z.string().max(90000).base64() }),
  z.strictObject({ type: z.literal('commit') }),
  z.strictObject({ type: z.literal('approve'), id: z.string().uuid() }),
  z.strictObject({ type: z.literal('consent'), id: z.string(), choice: z.number().int() }),
])

function localAction(kind: Kind, text: string): Action {
  if (kind === 'mac') return localMac(text)
  if (kind === 'draft') return action.parse({ kind, value: text })
  const expr = text.match(
    /^(?:请计算|计算|改成|改为)?\s*(\d{1,4})\s*(?:乘以|乘|[xX×*])\s*(\d{1,4})[。]?$/u,
  )
  if (!expr) throw Error('invalid_expression')
  return action.parse({ kind, left: Number(expr[1]), right: Number(expr[2]) })
}

function failures(e: unknown) {
  const known = [
    'unsupported_application',
    'open_only',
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
    'socket_error',
    'invalid_expression',
    'permission_required',
    'cua_consent_denied',
    'no_tool_call',
    'turn_timeout',
    'invalid_commit',
    'write_pending',
    'reconcile_required',
    'dsh_not_installed',
    'cua_startup_failed',
    'cua_operation_failed',
    'cua_sandbox_unavailable',
    'missing_or_invalid_key',
    'invalid_pcm',
    'ECONNRESET',
    'ENOTFOUND',
    'handshake_http_401',
    'handshake_http_403',
    'handshake_http_429',
    'provider_error',
  ]
  return e instanceof Error && known.includes(e.message) ? e.message : 'request_failed'
}

type LabOptions = {
  desktop?: boolean
  apiKey?: string
  voiceStart?: boolean
  native?: boolean
  sandbox?: boolean
}

function attach(ws: WebSocket, options: LabOptions) {
  let epoch = 0
  let generation: number | undefined
  let current: Controller | MacController | undefined
  let ticket: Ticket | undefined
  let withFrame = false
  let voice: RealtimeTurn | undefined
  let expiring: NodeJS.Timeout | undefined
  let confirming = false
  let pendingConsent: { id: string; choose: (i: number) => void } | undefined
  let native: CuaConnection | undefined
  let live: LiveSession | undefined
  let choices: App[] = catalog
  const session = new AbortController()
  const send = (type: string, extra: object = {}) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, generation, ...extra }))
  }
  const consent: Consent = (message, labels, signal) =>
    new Promise((resolve) => {
      const id = randomBytes(12).toString('hex')
      const until = AbortSignal.any([
        signal,
        session.signal,
        AbortSignal.timeout(options.desktop ? 60000 : 18000),
      ])
      function choose(i: number) {
        if (pendingConsent?.id === id) pendingConsent = undefined
        until.removeEventListener('abort', cancel)
        const label = labels[i]
        resolve(options.desktop && label && /^(Always |始终|总是|永久)/.test(label) ? undefined : label)
      }
      function cancel() {
        choose(-1)
      }
      pendingConsent = { id, choose }
      until.addEventListener('abort', cancel, { once: true })
      if (until.aborted) return cancel()
      send('consent', { id, message, labels })
    })
  function invalidate() {
    epoch++
    current?.stop()
    pendingConsent?.choose(-1)
    clearTimeout(expiring)
    voice = undefined
    withFrame = false
    ticket = undefined
  }
  const targets = new Map<Kind, Controller | MacController>()
  function controller(kind: Kind) {
    if ((kind === 'mac') !== !!options.desktop) throw Error('wrong_target')
    const existing = targets.get(kind)
    if (existing) return existing
    if (options.desktop || options.sandbox || (options.native && !native))
      throw Error('permission_required')
    const target = native ? native.fixture(kind) : new LocalWindow(kind)
    const ctl = new Controller(target)
    targets.set(kind, ctl)
    return ctl
  }

  async function liveCommand(msg: z.infer<typeof liveRequest>) {
    if (!options.desktop || !options.apiKey || !native || !targets.has('mac'))
      throw Error('live_unavailable')
    if (msg.type === 'live.stop') {
      live?.stop()
      return
    }
    if (msg.type === 'live.catalog') {
      if (!live?.active) {
        choices = await native.running()
        send('live', { event: 'apps', apps: choices.map((app) => app.name) })
      }
      return
    }
    if (msg.type === 'live.start') {
      if (live?.active || confirming || pendingConsent) throw Error('write_pending')
      const apps = choices.filter((app) => msg.apps.includes(app.name))
      if (apps.length !== msg.apps.length) throw Error('live_scope')
      invalidate()
      generation = undefined
      const key = options.apiKey
      live = new LiveSession({
        apps,
        auto: msg.auto,
        reviewSpeech: msg.reviewSpeech,
        driver: native,
        model: (events) => openLive(key, apps, events),
        emit: (event, fields) => {
          if (event === 'ended' || event === 'interrupted') pendingConsent?.choose(-1)
          send('live', { event, ...fields })
        },
      })
      return
    }
    if (!live?.active) return
    if (msg.type === 'live.submitSpeech') live.submitSpeech(msg.ids)
    else if (msg.type === 'live.interrupt') live.interrupt()
    else if (msg.type === 'live.text') live.typed(msg.text)
    else if (msg.type === 'live.approve') live.approve(msg.id, msg.accept)
    else if (msg.type === 'live.frame') live.frame(Buffer.from(msg.jpeg, 'base64'))
  }
  async function handle(data: Buffer, binary: boolean) {
    let owner = epoch
    try {
      if (binary) {
        if (live?.active) live.audio(data)
        else if (voice?.acceptingInput) voice.audio(data)
        return
      }
      const raw = JSON.parse(data.toString())
      if (typeof raw?.type === 'string' && raw.type.startsWith('live.')) {
        try {
          await liveCommand(liveRequest.parse(raw))
        } catch (error) {
          if (live?.active) live.stop('live_protocol')
          else
            send('live', {
              event: 'ended',
              code:
                error instanceof Error && error.message === 'live_scope'
                  ? 'live_scope'
                  : 'live_unavailable',
            })
        }
        return
      }
      const msg = request.parse(raw)
      if (msg.type === 'consent') {
        if (pendingConsent?.id === msg.id) pendingConsent.choose(msg.choice)
        return
      }
      if (live?.active) {
        if (msg.type === 'stop') live.stop()
        return
      }
      if (msg.type === 'stop') {
        invalidate()
        send('stopped', { inFlight: confirming })
        return
      }
      if (msg.type === 'frame') {
        if (voice?.acceptingInput && withFrame) voice.image(Buffer.from(msg.jpeg, 'base64'))
        return
      }
      if (msg.type === 'commit') {
        if (voice?.acceptingInput) {
          voice.commit()
          send('thinking')
        }
        return
      }
      if (confirming) return
      if (msg.type === 'approve') {
        if (!ticket || !current || msg.id !== ticket.id) return
        const accepted = ticket
        ticket = undefined
        clearTimeout(expiring)
        confirming = true
        send('writing')
        try {
          if (current instanceof MacController) {
            const result = await current.execute(accepted.id).catch((err: unknown) => {
              if (err instanceof Error && ['cua_operation_failed', 'cua_closed'].includes(err.message))
                throw Error('mac_result_unknown')
              throw err
            })
            if (owner === epoch)
              send(result.status, { value: result.value, label: preview(accepted.action) })
            return
          }
          const outcome = await current.approve(accepted.id, true)
          if (owner === epoch || outcome === 'unknown')
            send(
              outcome,
              outcome === 'verified'
                ? { value: expected(accepted.action), label: preview(accepted.action) }
                : {},
            )
        } finally {
          confirming = false
        }
        return
      }
      invalidate()
      owner = epoch
      generation = msg.generation
      current = controller(msg.kind)
      const started = performance.now()
      send('thinking')
      const plan = await current.propose(async (signal) => {
        if (msg.source === 'local') return localAction(msg.kind, msg.text)
        const turn = new RealtimeTurn(connectQwen(options.apiKey ?? ''), {
          kind: msg.kind,
          mode: 'manual',
          signal,
          onEvent: (name, ms) => {
            if (epoch === owner) send('metric', { name, ms })
          },
        })
        await turn.ready
        signal.throwIfAborted()
        if (msg.source === 'voice') {
          voice = turn
          withFrame = !!msg.withFrame && msg.kind === 'multiply'
          send('listen')
        } else turn.text(msg.text)
        return (await turn.result).action
      })
      if (owner !== epoch) return
      voice = undefined
      ticket = plan
      send('preview', {
        id: plan.id,
        label: preview(plan.action),
        ms: Math.round(performance.now() - started),
      })
      expiring = setTimeout(() => {
        if (ticket === plan) {
          invalidate()
          send('expired')
        }
      }, 30000)
    } catch (e) {
      if (owner === epoch) {
        live?.stop('live_protocol')
        invalidate()
        send('failed', { code: failures(e) })
      }
    }
  }
  ws.on('message', (data, binary) => {
    void handle(data as Buffer, binary)
  })
  ws.on('error', () => ws.terminate())
  const disposed = Promise.withResolvers<void>()
  let opening: Promise<void> | undefined
  ws.once('close', () => {
    live?.stop()
    invalidate()
    session.abort()
    void Promise.resolve(opening)
      .then(() => native?.close())
      .catch(() => console.warn('Could not fully close the DSH session'))
      .finally(disposed.resolve)
  })
  const ready = () =>
    send('ready', {
      cloud: !!options.apiKey,
      voiceStart: !!options.apiKey && !!options.voiceStart,
      desktop: !!options.desktop,
      apps: options.desktop ? appNames : undefined,
      native: !!options.native,
      sandbox: !!options.sandbox,
    })
  if (!options.native && !options.sandbox && !options.desktop) ready()
  else
    opening = CuaConnection.open({
      consent: options.native || options.desktop ? consent : undefined,
      signal: session.signal,
    })
      .then(async (connection) => {
        if (session.signal.aborted) {
          await connection.close()
          return
        }
        native = connection
        if (options.sandbox) {
          const simulations = await connection.simulations(session.signal)
          for (const kind of ['draft', 'multiply'] as const)
            targets.set(kind, new Controller(simulations[kind]))
          ready()
          return
        }
        const status = await connection.capabilities(session.signal)
        if (options.desktop && status.platform !== 'macos') throw Error('permission_required')
        if (!status.permissions.accessibility || status.sessionLocked !== false)
          throw Error('permission_required')
        if (options.desktop) targets.set('mac', new MacController(connection))
        ready()
      })
      .catch((e) => {
        send('failed', { code: failures(e) })
        ws.close()
      })
  return disposed.promise
}

export async function startLab(options: LabOptions = {}) {
  if ([options.desktop, options.native, options.sandbox].filter(Boolean).length > 1)
    throw Error('conflicting_targets')
  const nonce = randomBytes(24).toString('hex')
  const assets = new Map<string, { mime: string; body: string }>()
  for (const [name, mime] of [
    ['index.html', 'text/html'],
    ['app.js', 'text/javascript'],
    ['live.js', 'text/javascript'],
    ['pcm.js', 'text/javascript'],
    ['style.css', 'text/css'],
  ] as const) {
    const body = await readFile(new URL('../web/' + name, import.meta.url), 'utf8')
    assets.set(name === 'index.html' ? '/' : '/' + name, {
      mime,
      body: body.replace('__LAB_NONCE__', nonce),
    })
  }
  let host = ''
  const http = createServer((req, res) => {
    const asset = assets.get(req.url ?? '')
    if (req.method !== 'GET' || !asset || req.headers.host !== host) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, {
      'Content-Type': asset.mime + '; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy':
        options.desktop && options.apiKey
          ? 'camera=(), display-capture=(self), microphone=(self)'
          : 'camera=(), display-capture=(), microphone=(self)',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self' ws://" +
        host +
        "; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
    })
    res.end(asset.body)
  })
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 720_000, perMessageDeflate: false })
  const sessions = new Set<Promise<void>>()
  http.on('upgrade', (req, socket, head) => {
    if (
      req.headers.host !== host ||
      req.headers.origin !== 'http://' + host ||
      req.url !== '/session' ||
      req.headers['sec-websocket-protocol'] !== nonce ||
      sockets.clients.size
    ) {
      socket.destroy()
      return
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const done = attach(ws, options)
      sessions.add(done)
      void done.finally(() => sessions.delete(done))
    })
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const addr = http.address()
  if (!addr || typeof addr === 'string') throw Error('no_loopback')
  host = '127.0.0.1:' + addr.port
  return {
    url: 'http://' + host,
    close: async () => {
      for (const ws of sockets.clients) ws.terminate()
      sockets.close()
      const closed = new Promise<void>((resolve) => http.close(() => resolve()))
      http.closeAllConnections()
      await Promise.all([closed, ...sessions])
    },
  }
}
