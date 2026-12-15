import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { RealtimeTurn, connectQwen } from '../src/qwen.ts'
import { streamSample } from '../src/audio.ts'

const answer = {
  type: 'function_call',
  name: 'preview_multiply',
  arguments: '{"left":123,"right":789}',
  call_id: 'call-1',
}
const finish = { type: 'response.done', response: { id: 'r', status: 'completed', output: [answer] } }

async function fixture(t: TestContext, auto = false) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const abort = new AbortController()
  const events: Record<string, unknown>[] = []
  const accepted = once(server, 'connection')
  const ws = new WebSocket('ws://127.0.0.1:' + address.port)
  const turn = new RealtimeTurn(ws, {
    kind: 'multiply',
    mode: auto ? 'server_vad' : 'manual',
    signal: abort.signal,
  })
  const [remote] = (await accepted) as [WebSocket]
  const send = (event: unknown) => remote.send(JSON.stringify(event))
  t.after(() => {
    abort.abort()
    remote.terminate()
    server.close()
  })
  remote.on('message', (buf) => {
    const e = JSON.parse(buf.toString())
    events.push(e)
    if (e.type === 'session.update') send({ type: 'session.updated' })
  })
  send({ type: 'session.created' })
  await turn.ready
  return { events, send, abort, turn, remote }
}

test('manual audio is streamed before JPEG; deltas cannot dispatch, complete action returns a preview', async (t) => {
  const { events, remote, send, turn } = await fixture(t)
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  assert.throws(() => turn.image(jpeg), /audio_required/)
  remote.on('message', (buf) => {
    if (JSON.parse(buf.toString()).type === 'response.create') {
      send({ type: 'response.created', response: { id: 'r' } })
      send({ type: 'response.function_call_arguments.delta', delta: 'malformed' })
      send({ type: 'response.function_call_arguments.done', arguments: answer.arguments })
      send({ type: 'response.output_item.done', item: answer })
      send(finish)
    }
  })
  const returned = once(remote, 'close')
  const result = await streamSample(turn, Buffer.alloc(6400), new AbortController().signal, {
    vad: false,
    jpeg,
  })
  await returned
  assert.deepEqual(result.action, { kind: 'multiply', left: 123, right: 789 })
  assert.deepEqual(
    events.map((e) => e.type),
    [
      'session.update',
      'input_audio_buffer.append',
      'input_image_buffer.append',
      'input_audio_buffer.append',
      'input_audio_buffer.commit',
      'response.create',
      'conversation.item.create',
    ],
  )
  assert.deepEqual(events.at(-1)?.item, {
    type: 'function_call_output',
    call_id: 'call-1',
    output: JSON.stringify({ status: 'preview_only', executed: false }),
  })
})

test('server VAD never sends manual commit, drops excess frames and records speech stop', async (t) => {
  const { events, send, turn, remote } = await fixture(t, true)
  turn.audio(Buffer.alloc(3200))
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  assert.equal(turn.image(jpeg), true)
  assert.equal(turn.image(jpeg), false)
  assert.throws(() => turn.commit())
  send({ type: 'input_audio_buffer.speech_started' })
  send({ type: 'input_audio_buffer.speech_stopped' })
  send(finish)
  const closed = once(remote, 'close')
  const result = await turn.result
  await closed
  assert.ok(result.timings.speechStopped !== undefined)
  assert.equal(
    events.some((e) => e.type === 'response.create' || e.type === 'input_audio_buffer.commit'),
    false,
  )
})

test('interruption before response.done revokes a complete-looking call', async (t) => {
  const { turn, send, abort } = await fixture(t)
  turn.text('123 × 789')
  send({ type: 'response.output_item.done', item: answer })
  abort.abort()
  await assert.rejects(turn.result, /cancelled/)
  assert.equal(turn.acceptingInput, false)
})

test('second speech start supersedes an unfinished VAD turn', async (t) => {
  const { turn, send } = await fixture(t, true)
  turn.audio(Buffer.alloc(3200))
  send({ type: 'input_audio_buffer.speech_started' })
  send({ type: 'input_audio_buffer.speech_stopped' })
  send({ type: 'input_audio_buffer.speech_started' })
  await assert.rejects(turn.result, /interrupted/)
})

for (const [error, result] of Object.entries({
  incomplete_response: { status: 'cancelled', output: [answer] },
  ambiguous_calls: { status: 'completed', output: [answer, answer] },
  invalid_tool_call: { status: 'completed', output: [{ ...answer, name: 'cua_run_code' }] },
  no_tool_call: { status: 'completed', output: [] },
})) {
  test('reject ' + error, async (t) => {
    const { turn, send } = await fixture(t)
    turn.text('123 × 789')
    send({ type: 'response.done', response: result })
    await assert.rejects(turn.result, new RegExp(error))
  })
}

test('redact vendor messages and reject empty credentials before networking', async (t) => {
  assert.throws(() => connectQwen(''), /missing_or_invalid_key/)
  const { turn, send } = await fixture(t)
  send({ type: 'error', error: { code: 'arbitrary', message: 'private prompt' } })
  await assert.rejects(turn.result, { message: 'provider_error' })
})
