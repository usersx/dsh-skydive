import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { CuaConnection } from '../dist/cua.js'
import { Controller } from '../dist/runtime.js'
import { RealtimeTurn, connectQwen } from '../dist/qwen.js'
import { streamSample } from '../dist/audio.js'

// Explicit online test. Only use the disposable in-memory PTC target. Check the
// synthetic inputs before running; never attach an application or screen.
const key = process.env.DASHSCOPE_API_KEY
if (!key) throw Error('DASHSCOPE_API_KEY required')
const controller = new AbortController()
const cua = await CuaConnection.open({ signal: controller.signal })
process.once('SIGINT', () => controller.abort())
try {
  const { multiply } = await cua.simulations(controller.signal)
  const session = new Controller(multiply)
  controller.signal.addEventListener('abort', () => session.stop(), { once: true })
  async function propose(name, right) {
    const pcm = await readFile('.local/' + name + '.pcm')
    const ticket = await session.propose(async (signal) => {
      const turn = new RealtimeTurn(connectQwen(key), { kind: 'multiply', mode: 'manual', signal })
      const { action, timings } = await streamSample(turn, pcm, signal, { vad: false })
      assert.deepEqual(action, { kind: 'multiply', left: 123, right })
      console.log(name, timings)
      return action
    })
    return ticket
  }
  const old = await propose('calc', 456)
  const late = Promise.withResolvers()
  const blocked = session.approve(old.id, late.promise)
  const replacement = await propose('correct', 789)
  late.resolve(true)
  assert.equal(await blocked, 'blocked')
  const before = await multiply.observe(controller.signal)
  assert.equal(before.revision, '0')
  assert.equal(before.value, '')
  const write = performance.now()
  assert.equal(await session.approve(replacement.id, true), 'verified')
  const latency = Math.round(performance.now() - write)
  const after = await multiply.observe(controller.signal)
  assert.equal(after.revision, '1')
  assert.equal(after.value, '97047')
  console.log(
    JSON.stringify({
      target: 'DSH PTC simulation',
      previous: 'blocked',
      writes: 1,
      value: after.value,
      approvedToVerifiedMs: latency,
    }),
  )
} finally {
  controller.abort()
  await cua.close()
}
