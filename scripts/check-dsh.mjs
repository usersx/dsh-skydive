import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { WebSocket } from 'ws'
import { strict as assert } from 'node:assert'

const env = { ...process.env, SKYDIVE_NATIVE: '0', SKYDIVE_MAC: '0', SKYDIVE_VOICE_START: '0' }
delete env.DASHSCOPE_API_KEY
const child = spawn(process.execPath, ['scripts/launch.mjs'], {
  stdio: ['ignore', 'pipe', 'inherit'],
  env,
})
const ended = once(child, 'exit')
const controller = new AbortController()
const timer = setTimeout(() => controller.abort(), 35_000)
const lines = createInterface({ input: child.stdout })
let ws
try {
  const [line] = await Promise.race([
    once(lines, 'line', { signal: controller.signal }),
    ended.then(() => {
      throw Error('profile exited early')
    }),
  ])
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0]
  assert(url, 'missing loopback URL')
  const page = await (await fetch(url, { signal: controller.signal })).text()
  const nonce = page.match(/name="session" content="([a-z0-9]+)"/)?.[1]
  assert.ok(nonce, 'missing session')
  ws = new WebSocket(url.replace('http:', 'ws:') + '/session', nonce, { origin: url })
  const { promise, resolve, reject } = Promise.withResolvers()
  controller.signal.addEventListener('abort', () => reject(Error('timeout')))
  let step = 0
  ws.on('error', reject)
  ws.on('close', () => reject(Error('unexpected disconnect')))
  const send = (event) => ws.send(JSON.stringify(event))
  const plan = (kind, text) => send({ type: 'plan', source: 'local', kind, text, generation: ++step })
  ws.on('message', (buf) => {
    try {
      const msg = JSON.parse(buf.toString())
      switch (msg.type) {
        case 'ready':
          assert.equal(msg.sandbox, true)
          assert.equal(msg.native, false)
          assert.equal(msg.cloud, false)
          plan('multiply', '123 × 456')
          break
        case 'preview':
          if (step === 1) {
            send({ type: 'stop' })
            plan('multiply', '改成 123 × 789')
            send({ type: 'approve', id: msg.id })
          } else send({ type: 'approve', id: msg.id })
          break
        case 'verified':
          assert.equal(msg.generation, step)
          if (step === 2) {
            assert.equal(msg.value, '97047')
            console.log('DSH: corrected calculation verified')
            plan('draft', '周四')
          } else {
            assert.equal(msg.value, '周四')
            console.log('DSH: draft verified')
            resolve()
          }
          break
        case 'failed':
        case 'unknown':
        case 'blocked':
          reject(Error(msg.code ?? msg.type))
      }
    } catch (e) {
      reject(e)
    }
  })
  await promise
} finally {
  clearTimeout(timer)
  ws?.terminate()
  lines.close()
  if (child.exitCode === null) child.kill('SIGTERM')
  await ended
}
