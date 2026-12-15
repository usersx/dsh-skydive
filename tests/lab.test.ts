import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { startLab } from '../src/lab.ts'
import { apply } from '../src/plugin.ts'

async function setup(t: TestContext, apiKey?: string, voiceStart = false) {
  const app = await startLab({ apiKey, voiceStart })
  t.after(() => app.close())
  const response = await fetch(app.url)
  assert.equal(response.status, 200)
  const html = await response.text()
  const nonce = html.match(/name="session" content="([a-z0-9]+)"/)?.[1]
  assert.ok(nonce)
  const endpoint = app.url.replace('http:', 'ws:') + '/session'
  return { app, html, nonce, endpoint }
}
async function socket(t: TestContext) {
  const { app, nonce, endpoint } = await setup(t)
  const ws = new WebSocket(endpoint, nonce, { origin: app.url })
  const received: Record<string, unknown>[] = []
  const waiters = new Map<string, (msg: Record<string, unknown>) => void>()
  ws.on('message', (buf) => {
    const event = JSON.parse(buf.toString())
    const waiter = waiters.get(event.type)
    if (waiter) {
      waiters.delete(event.type)
      waiter(event)
    } else received.push(event)
  })
  const wait = async (type: string) => {
    const index = received.findIndex((e) => e.type === type)
    if (index !== -1) return received.splice(index, 1)[0]!
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('timeout ' + type)), 3000)
      waiters.set(type, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }
  const send = (msg: Record<string, unknown>) => ws.send(JSON.stringify(msg))
  const plan = (text: string, generation: number, kind = 'multiply') =>
    send({ type: 'plan', kind, text, source: 'local', generation })
  const ready = await wait('ready')
  assert.equal(ready.cloud, false)
  assert.equal(ready.native, false)
  return { ws, send, wait, plan, received }
}

test('web session rejects stale tickets and handles an edit, explicit confirmation and readback', async (t) => {
  const { plan, wait, send } = await socket(t)
  plan('123 × 456', 1)
  const first = await wait('preview')
  send({ type: 'stop' })
  await wait('stopped')
  plan('改成 123 × 789', 2)
  const latest = await wait('preview')
  assert.equal(latest.label, '123 × 789')
  assert.equal(latest.generation, 2)
  send({ type: 'approve', id: first.id })
  send({ type: 'approve', id: latest.id })
  const checked = await wait('verified')
  assert.equal(checked.value, '97047')
  assert.equal(checked.generation, 2)
  plan('周四', 3, 'draft')
  const draft = await wait('preview')
  send({ type: 'approve', id: draft.id })
  assert.equal((await wait('verified')).value, '周四')
})
test('invalid requests do not prevent subsequent requests and have no script fallback', async (t) => {
  const { plan, wait, send } = await socket(t)
  send({ type: 'cua_run_code', code: 'not an accepted action' })
  await wait('failed')
  plan('open a new window', 2)
  assert.equal((await wait('failed')).code, 'invalid_expression')
  send({ type: 'plan', source: 'text', kind: 'multiply', generation: 3, text: '123 × 456' })
  assert.equal((await wait('failed')).code, 'missing_or_invalid_key')
  plan('1*2', 4)
  assert.equal((await wait('preview')).label, '1 × 2')
})
test('only same-origin clients with a launch nonce may connect; assets never contain the cloud key', async (t) => {
  const placeholder = 'this-is-only-a-test-key'
  const { html, nonce, app, endpoint } = await setup(t, placeholder)
  assert.equal(html.includes(placeholder), false)
  for (const file of ['app.js', 'pcm.js', 'style.css']) {
    const res = await fetch(app.url + '/' + file)
    assert.equal(res.status, 200)
    assert.equal((await res.text()).includes(placeholder), false)
  }
  for (const file of ['.env', 'package.json', 'src/qwen.ts', '.local/calc.pcm']) {
    assert.equal((await fetch(app.url + '/' + file)).status, 404)
  }
  for (const [protocol, origin] of [
    [nonce, 'https://other.invalid'],
    ['invalid', app.url],
  ] as const) {
    const ws = new WebSocket(endpoint, protocol, { origin })
    await once(ws, 'error')
  }
})
test('Cordis starts on readiness and closes on disposal', async () => {
  let run: Function | undefined
  let close: Function | undefined
  const state = { stopped: false }
  const mock = {
    get(name: string) {
      return name === 'appReady'
        ? {
            onReady(fn: () => void) {
              run = fn
              return () => {
                state.stopped = true
              }
            },
          }
        : () => assert.fail('startup failure')
    },
    effect(fn: () => () => Promise<void>) {
      close = fn()
    },
  }
  apply(mock as unknown as Parameters<typeof apply>[0])
  assert.ok(run)
  assert.ok(close)
  run()
  await close()
  assert.equal(state.stopped, true)
})

test('only an explicit voice launch with a configured key selects Qwen, without sending credentials', async (t) => {
  for (const [key, voiceStart, expected] of [
    [undefined, true, false],
    ['test-placeholder', false, false],
    ['test-placeholder', true, true],
  ] as const) {
    const { app, endpoint, nonce } = await setup(t, key, voiceStart)
    const ws = new WebSocket(endpoint, nonce, { origin: app.url })
    const [data] = await once(ws, 'message')
    const event = JSON.parse(data.toString())
    assert.equal(event.type, 'ready')
    assert.equal(event.voiceStart, expected)
    assert.equal(event.cloud, !!key)
    assert.equal(data.toString().includes('test-placeholder'), false)
    ws.close()
  }
})
