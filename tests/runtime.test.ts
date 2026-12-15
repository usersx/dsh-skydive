import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCall, type Action } from '../src/actions.ts'
import { Controller, LocalWindow, type Target } from '../src/runtime.ts'
import { fixtureOperation, fixtureProgram } from '../src/native.ts'

const old = { kind: 'multiply', left: 123, right: 456 } as const
const correction = { ...old, right: 789 } as const

test('only confirmed, current requests can write, including concurrent approval', async () => {
  const a = new LocalWindow('multiply')
  const b = new LocalWindow('multiply', 'B')
  const c = new Controller(a)
  const ticket = await c.propose(async () => old)
  const late = Promise.withResolvers<boolean>()
  const pending = c.approve(ticket.id, late.promise)
  const fresh = await c.propose(async () => correction)
  late.resolve(true)
  assert.equal(await pending, 'blocked')
  assert.equal(await c.approve('another-ticket', true), 'blocked')
  assert.deepEqual(await Promise.all([c.approve(fresh.id, true), c.approve(fresh.id, true)]), [
    'verified',
    'blocked',
  ])
  assert.equal(a.value, '97047')
  assert.equal(b.value, '')
})

test('stop discards late inference, approval and denial without dispatch', async () => {
  const a = new LocalWindow('draft')
  const c = new Controller(a)
  const late = Promise.withResolvers<Action>()
  const started = Promise.withResolvers<void>()
  const stale = c.propose(async () => {
    started.resolve()
    return late.promise
  })
  await started.promise
  c.stop()
  late.resolve({ kind: 'draft', value: '周三' })
  await assert.rejects(stale, { name: 'AbortError' })
  const fresh = await c.propose(async () => ({ kind: 'draft', value: '周四' }))
  assert.equal(await c.approve(fresh.id, false), 'blocked')
  assert.equal(await c.approve(fresh.id, true), 'blocked')
  assert.equal(a.value, '')
})

test('same application, manual edit, even if reverted, invalidates a preview', async () => {
  const a = new LocalWindow('draft')
  const c = new Controller(a)
  const t = await c.propose(async () => ({ kind: 'draft', value: '周四' }))
  a.edit('周五')
  a.edit('')
  assert.equal(await c.approve(t.id, true), 'blocked')
  assert.equal(a.value, '')
})

test('lost dispatch acknowledgement blocks retries until an explicit readback', async () => {
  const a = new LocalWindow('multiply')
  const target: Target = {
    kind: a.kind,
    observe: a.observe.bind(a),
    async apply(...args) {
      await a.apply(...args)
      throw Error('lost response')
    },
  }
  const c = new Controller(target)
  const t = await c.propose(async () => correction)
  assert.equal(await c.approve(t.id, true), 'unknown')
  assert.equal(await c.approve(t.id, true), 'blocked')
  await assert.rejects(
    c.propose(async () => old),
    /reconcile_required/,
  )
  assert.equal((await c.reconcile()).value, '97047')
  assert.deepEqual((await c.propose(async () => old)).action, old)
})

test('a cancelled write is not reported as verified and cannot overlap another write', async () => {
  const began = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const c = new Controller({
    kind: 'multiply',
    async observe() {
      return { window: 'x', revision: '2', value: '' }
    },
    async apply() {
      began.resolve()
      await finish.promise
    },
  })
  const t = await c.propose(async () => old)
  const pending = c.approve(t.id, true)
  await began.promise
  c.stop()
  await assert.rejects(
    c.propose(async () => correction),
    /write_pending/,
  )
  finish.resolve()
  assert.equal(await pending, 'unknown')
})

test('reject foreign tool names, control characters, additional fields and out-of-range numbers', () => {
  for (const args of [
    '{"left":1,"right":2,"code":"abc"}',
    '{"left":-1,"right":7}',
    '{"left":0.01,"right":2}',
    '{"left":1,"right":10000}',
    'null',
    '[1,2]',
  ]) {
    assert.throws(() => parseCall('multiply', 'preview_multiply', args))
  }
  assert.throws(() => parseCall('draft', 'cua_run_code', '{}'))
  assert.throws(() => parseCall('draft', 'preview_draft', JSON.stringify({ value: 'a\nb' })))
  assert.equal(parseCall('draft', 'preview_draft', '{"value":"周四"}').kind, 'draft')
})

function mockNative(tree: string) {
  const calls: string[][] = []
  const windows = [
    { windowId: 'opaque-B', title: 'Skydive Lab B', isOnScreen: true, onCurrentSpace: true },
    { windowId: 'opaque-A', title: 'Skydive Lab A', isOnScreen: true, onCurrentSpace: true },
  ]
  const cap = {
    platform: 'macos',
    permissions: { accessibility: true, screenRecording: false },
    sessionLocked: false,
  }
  const api = {
    async getCapabilities() {
      return cap
    },
    async getApp() {
      return {
        async getWindows() {
          return windows
        },
        async getWindow(id: string) {
          assert.equal(id, 'opaque-A')
          return {
            async getAccessibilityTree() {
              return tree
            },
            async setValue(id: string, text: string) {
              calls.push([id, text])
              return { dispatched: true }
            },
          }
        },
      }
    },
  }
  return { api, calls, windows, cap }
}
const input =
  '  - [4] AXTextField valueWritable=true selectionWritable=true value="" id="skydive.input.A"'
const answer = '  - AXStaticText = "97047" id="skydive.answer.A"'
const cmd = { app: 'fixture', field: 'input' } as const

test('native template reads only A, targets the latest element and checks permission', async () => {
  const { api, cap, calls, windows } = mockNative(input + '\n' + answer)
  const before = await fixtureOperation(api, cmd)
  assert.equal(before.value, '97047')
  await fixtureOperation(api, { ...cmd, before, text: '123 × 789' })
  assert.deepEqual(calls, [['4', '123 × 789']])
  await assert.rejects(
    fixtureOperation(api, { ...cmd, before: { ...before, window: 'opaque-B' }, text: '0' }),
  )
  windows.push({ ...windows[1]! })
  await assert.rejects(fixtureOperation(api, cmd), /unavailable/)
  cap.permissions.accessibility = false
  await assert.rejects(fixtureOperation(api, cmd), /permission/)
  assert.equal(calls.length, 1)
})

test('unreadable, ambiguous, protected and disabled native fields fail closed', async () => {
  for (const line of [
    input + '\n' + input,
    input.replace('value=""', 'value=unavailable'),
    input.replace('true', 'false'),
    input.replace(' valueWritable', ' disabled valueWritable'),
    input.replace(' valueWritable', ' subrole=AXSecureTextField valueWritable'),
  ]) {
    const { api, calls } = mockNative(line + '\n' + answer)
    await assert.rejects(fixtureOperation(api, cmd))
    assert.equal(calls.length, 0)
  }
})

test('model supplied text stays data inside the fixed PTC template', async () => {
  const value = '"); throw Error("oops"); //'
  const code = fixtureProgram('draft', {
    before: { window: 'opaque-A', revision: '', value: '' },
    action: { kind: 'draft', value },
  })
  const { api, calls } = mockNative('  3 AXTextField valueWritable=true value="" id="skydive.draft.A"')
  // Exercise the generated template with a test double only. No real CUA or model.
  const run = new Function('cua', 'inspect', 'return (async()=>{' + code + '})()')
  await run(api, () => {})
  assert.deepEqual(calls, [['3', value]])
})
