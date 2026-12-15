import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

test('microphone worklet sends 100 ms PCM packets and flushes before commit', () => {
  const packets: (ArrayBuffer | null)[] = []
  const port = { onmessage: () => {}, postMessage: (s: ArrayBuffer | null) => packets.push(s) }
  const source = readFileSync(new URL('../web/pcm.js', import.meta.url), 'utf8')
  type Worklet = { process: (values: Float32Array[][]) => void }
  let worklet: Worklet | undefined
  runInNewContext(source, {
    AudioWorkletProcessor: class {
      port = port
    },
    registerProcessor(name: string, Ctor: new () => Worklet) {
      assert.equal(name, 'mono-pcm')
      worklet = new Ctor()
    },
  })
  assert.ok(worklet)
  const samples = new Float32Array(1664)
  samples.set([-1, 1, 0, 0.5, -0.5])
  for (let i = 0; i < samples.length; i += 128) worklet.process([[samples.subarray(i, i + 128)]])
  port.onmessage()
  assert.deepEqual(
    packets.map((p) => p?.byteLength ?? null),
    [3200, 128, null],
  )
  assert.deepEqual([...new Int16Array(packets[0]!, 0, 5)], [-32768, 32767, 0, 16384, -16384])
})
