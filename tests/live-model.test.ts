import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket, { WebSocketServer } from 'ws'
import { LiveQwen } from '../src/live-model.ts'
import { catalog } from '../src/live-actions.ts'

async function stream(t: TestContext) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  async function pair() {
    const incoming = once(server, 'connection')
    const local = new WebSocket('ws://127.0.0.1:' + (address as { port: number }).port)
    const [peer] = (await incoming) as [WebSocket]
    const data: Record<string, unknown>[] = []
    const send = (item: unknown) => peer.send(JSON.stringify(item))
    peer.on('message', (buf) => {
      const e = JSON.parse(buf.toString())
      data.push(e)
      if (e.type === 'session.update') send({ type: 'session.updated' })
    })
    return { local, peer, send, data }
  }
  const asr = await pair(),
    omni = await pair()
  const events: string[] = []
  const model = new LiveQwen(omni.local, asr.local, catalog.slice(0, 2), {
    speech: (id) => events.push('speech ' + id),
    transcript: (text, final, id) => events.push([text, final, id].join('/')),
    error: (code) => events.push(code),
  })
  t.after(() => {
    model.close()
    omni.peer.terminate()
    asr.peer.terminate()
    server.close()
  })
  for (const pair of [omni, asr]) pair.send({ type: 'session.created' })
  await model.ready
  const frame = Buffer.from([255, 216, 255, 217])
  const audio = Buffer.alloc(3200)
  const feed = () => {
    model.audio(audio)
    assert(model.frame(frame))
  }
  return { omni, asr, model, events, frame, feed, audio }
}
async function poll(check: () => boolean) {
  for (let i = 0; i < 120; i++) {
    if (check()) return
    await sleep(10)
  }
  throw Error('missing event')
}
const action = { operation: 'calculate', app: '计算器', target: '', value: '432*21' }
function response(id: string) {
  return {
    type: 'response.done',
    response: {
      status: 'completed',
      id,
      output: [
        {
          type: 'function_call',
          name: 'desktop_step',
          call_id: 'call-' + id,
          arguments: JSON.stringify(action),
        },
      ],
    },
  }
}
test('live input uses manual vision and separate streaming ASR, feedback keeps the socket alive', async (t) => {
  const { omni, asr, model, events, frame, feed } = await stream(t)
  assert.equal((omni.data[0]?.session as { turn_detection: unknown }).turn_detection, null)
  assert.equal(
    (asr.data[0]?.session as { turn_detection: { type: string } }).turn_detection.type,
    'server_vad',
  )
  assert(!model.frame(frame))
  feed()
  assert(!model.frame(frame))
  asr.send({ type: 'input_audio_buffer.speech_started', item_id: 'i' })
  asr.send({
    type: 'conversation.item.input_audio_transcription.text',
    text: '打开',
    stash: '计算器',
    item_id: 'i',
  })
  asr.send({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: '打开计算器。',
    item_id: 'i',
  })
  await poll(() => events.length === 3)
  assert.deepEqual(events, ['speech i', '打开计算器/false/i', '打开计算器。/true/i'])
  const result = model.decide('check', new AbortController().signal)
  await poll(() => omni.data.at(-1)?.type === 'response.create')
  assert.deepEqual(
    omni.data.map((e) => e.type),
    [
      'session.update',
      'input_audio_buffer.append',
      'input_image_buffer.append',
      'input_audio_buffer.commit',
      'conversation.item.create',
      'response.create',
    ],
  )
  assert.deepEqual(
    asr.data.map((e) => e.type),
    ['session.update', 'input_audio_buffer.append'],
  )
  omni.send(response('new'))
  const decision = await result
  assert.deepEqual(decision.step, action)
  model.feedback(decision, 'verified', '9072')
  await poll(() => omni.data.at(-1)?.type === 'conversation.item.create')
  assert.equal((omni.data.at(-1)?.item as { call_id: string }).call_id, 'call-new')
  assert.equal(omni.local.readyState, WebSocket.OPEN)
  await assert.rejects(model.decide('no new frame', new AbortController().signal), /live_missing_frame/)
})

test('an interrupted response is drained, stale IDs cannot satisfy the next command', async (t) => {
  const { omni, model, feed } = await stream(t)
  feed()
  const controller = new AbortController()
  const old = model.decide('first', controller.signal)
  await poll(() => omni.data.at(-1)?.type === 'response.create')
  controller.abort()
  await assert.rejects(old, /live_interrupted/)
  omni.send(response('old'))
  await sleep(1050)
  feed()
  const second = model.decide('updated', new AbortController().signal)
  await poll(() => omni.data.filter((e) => e.type === 'response.create').length === 2)
  omni.send(response('old'))
  omni.send(response('updated'))
  assert.equal((await second).callId, 'call-updated')
})

test('provider errors are redacted and close both transports', async (t) => {
  const { asr, omni, events } = await stream(t)
  asr.send({ type: 'error', error: { message: 'private' } })
  await poll(
    () => omni.local.readyState === WebSocket.CLOSED && asr.local.readyState === WebSocket.CLOSED,
  )
  assert.deepEqual(events, ['asr_error'])
})
