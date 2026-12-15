import { setTimeout as sleep } from 'node:timers/promises'
import { RealtimeTurn } from './qwen.ts'

// File playback uses the same packet cadence as the microphone (mono 16 kHz).
export async function streamSample(
  turn: RealtimeTurn,
  pcm: Buffer,
  signal: AbortSignal,
  options: { vad: boolean; jpeg?: Buffer },
) {
  if (pcm.length < 3200 || pcm.length % 2 || pcm.length > 28 * 32000) throw Error('invalid_pcm')
  await turn.ready
  const samples = options.vad ? Buffer.concat([pcm, Buffer.alloc(32000 * 1.5)]) : pcm
  const start = performance.now()
  let frameSent = false
  let complete = false
  const finished = turn.result.finally(() => {
    complete = true
  })
  void finished.catch(() => {})
  for (let i = 0; i < samples.length; i += 3200) {
    if (complete || !turn.acceptingInput) break
    signal.throwIfAborted()
    turn.audio(samples.subarray(i, i + 3200))
    if (options.jpeg && !frameSent) frameSent = turn.image(options.jpeg)
    const next = Math.min(i + 3200, samples.length) / 32
    await Promise.race([
      sleep(Math.max(0, start + next - performance.now()), undefined, { signal }),
      finished,
    ])
  }
  if (turn.acceptingInput && !options.vad) turn.commit()
  return finished
}
