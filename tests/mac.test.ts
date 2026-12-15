import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCall, toolFor } from '../src/actions.ts'
import { arithmetic, checkMac, localMac, describeMac } from '../src/mac-actions.ts'
import { desktopOperation, desktopProgram, type DesktopApi } from '../src/desktop.ts'
import { MacController } from '../src/mac-controller.ts'
import { startLab } from '../src/lab.ts'

test('only the dedicated Mac tool accepts catalog actions, never scripts, paths or other modes', async () => {
  assert.equal(toolFor('mac').function.name, 'preview_mac')
  assert.deepEqual(
    parseCall('mac', 'preview_mac', '{"app":"计算器","operation":"calculate","argument":"123×789"}'),
    localMac('用计算器算 123 × 789'),
  )
  assert.equal(localMac('请帮我打开计算器').app, '计算器')
  assert.equal(localMac('在日历中点击今天').argument, '今天')
  assert.equal(localMac('在 Safari 向下滚动').argument, 'down')
  assert.equal(localMac('请新建文稿：保留标点。').argument, '保留标点。')
  for (const input of [
    { app: '/tmp/A.app', operation: 'open', argument: '' },
    { app: 'Chrome', operation: 'open', argument: 'https://example.invalid' },
    { app: '计算器', operation: 'calculate', argument: '1+2;anything()' },
    { app: '邮件', operation: 'draft', argument: '私人信息' },
    { app: '文本编辑', operation: 'draft', argument: 'line1\nline2' },
    { app: 'Chrome', operation: 'click', argument: '确认付款' },
    { app: 'Safari', operation: 'click', argument: 'Ｓｅｎｄ' },
    { app: '访达', operation: 'click', argument: '删除' },
    { app: '日历', operation: 'click', argument: '今天', code: 'unknown' },
  ])
    assert.throws(() => checkMac(input))
  assert.throws(() => parseCall('mac', 'cua_run_code', '{}'))
  await assert.rejects(startLab({ desktop: true, sandbox: true }), /conflicting_targets/)
})

test('arithmetic is bounded to one expression and preserves result semantics', () => {
  for (const [input, value] of [
    ['12 × 28', 336],
    ['100-55', 45],
    ['0−42', -42],
    ['12÷4', 3],
    ['12+2', 14],
  ] as const) {
    assert.equal(arithmetic(input).result, value)
  }
  for (const invalid of ['1/0', '1000000*2', '1+2+3', '1e3*2', 'NaN', '1^2', 'Infinity'])
    assert.throws(() => arithmetic(invalid))
  assert.match(describeMac(localMac('123*789')), /123 × 789/)
})

function fakeApp(initial: string) {
  const calls: string[] = []
  const windows = [
    { windowId: 'w', onCurrentSpace: true, isOnScreen: true, bounds: { width: 500, height: 350 } },
  ]
  const caps = { permissions: { accessibility: true }, sessionLocked: false }
  const state = { tree: initial, pid: 13 }
  const w = {
    getAccessibilityTree: async () => state.tree,
    invoke: async (id: string) => {
      calls.push('press ' + id)
      return { dispatched: true }
    },
    scroll: async ({ deltaLinesY }: { deltaLinesY: number }) => {
      calls.push('scroll ' + deltaLinesY)
      return { dispatched: true }
    },
    setValue: async (id: string, value: string) => {
      calls.push(id + '=' + value)
      return { dispatched: true }
    },
  }
  const app = {
    activate: async () => {
      calls.push('activate')
      return { dispatched: false }
    },
    pressKey: async (key: string, modifiers: string[]) => {
      calls.push([modifiers.join(','), key].join('+'))
      return { dispatched: true }
    },
    getWindows: async () => windows,
    getWindow: async (id: string) => {
      calls.push('target ' + id)
      return w
    },
  }
  const api: DesktopApi = {
    getCapabilities: async () => caps,
    listApps: async () => [{ id: 'com.apple.calculator', pid: state.pid }],
    getApp: async () => app,
  }
  return { api, app, caps, state, calls, windows, w }
}
const safeClick = { appId: 'com.apple.calculator', operation: 'click', argument: '7' } as const
const seven = ' - [15] AXButton description="7" id="Seven"'
test('a unique AX button is scoped to the same pid, window and observation', async () => {
  const { api, calls, state, windows } = fakeApp(seven)
  const before = await desktopOperation(api, safeClick)
  if (!('revision' in before) || !before.revision) throw Error()
  const cmd = { ...safeClick, before }
  assert.equal(calls.includes('press 15'), false)
  state.pid = 14
  await assert.rejects(desktopOperation(api, cmd), /not_running|changed/)
  state.pid = 13
  state.tree = seven + ' updated'
  await assert.rejects(desktopOperation(api, cmd), /changed/)
  state.tree = seven
  windows[0]!.windowId = 'new-window'
  await assert.rejects(desktopOperation(api, cmd), /changed/)
  windows[0]!.windowId = 'w'
  await desktopOperation(api, cmd)
  assert.deepEqual(
    calls.filter((s) => s.startsWith('press')),
    ['press 15'],
  )
})

test('no dispatch to locked, secure, ambiguous or missing targets', async () => {
  const { api, calls, state, windows, caps } = fakeApp(seven)
  caps.sessionLocked = true
  await assert.rejects(desktopOperation(api, safeClick), /access_required/)
  caps.sessionLocked = false
  caps.permissions.accessibility = false
  await assert.rejects(desktopOperation(api, safeClick), /access_required/)
  caps.permissions.accessibility = true
  for (const unsafe of [
    seven + '\nAXSecureTextField',
    seven + '\nAXDialog',
    seven + '\n' + seven,
    seven.replace('7', '9'),
    '',
  ]) {
    state.tree = unsafe
    await assert.rejects(desktopOperation(api, safeClick))
  }
  windows.push({ ...windows[0]!, windowId: 'other' })
  await assert.rejects(desktopOperation(api, safeClick), /ambiguous_window/)
  assert(!calls.some((x) => x.startsWith('press')))
})

test('bounded window scrolling returns dispatch evidence only', async () => {
  const { api, calls } = fakeApp(seven)
  const cmd = { ...safeClick, operation: 'scroll', argument: 'down' } as const
  const before = await desktopOperation(api, cmd)
  if (!('revision' in before) || !before.revision) throw Error()
  assert.deepEqual(await desktopOperation(api, { ...cmd, before }), {
    status: 'dispatched',
    value: '已派发滚动',
  })
  assert(calls.includes('scroll -6'))
})

test('an already active application can report no activation dispatch', async () => {
  const { api } = fakeApp('')
  const result = await desktopOperation(api, { ...safeClick, operation: 'open', argument: '' })
  assert.ok('status' in result)
  assert.equal(result.status, 'verified')
})

test('system calculator remaps C to AC, refreshes stale element indices and verifies the displayed expression', async () => {
  const { api, w } = fakeApp('')
  let frame = 0
  const expected = ['Clear', 'AllClear', 'One', 'Two', 'Multiply', 'Three', 'Equals']
  const displays = [['9+4'], ['9+'], ['0'], ['1'], ['12'], ['12×'], ['12×3'], ['12×3', '36']]
  const keys = ['Clear', 'AllClear', 'One', 'Two', 'Multiply', 'Three', 'Equals']
  w.getAccessibilityTree = async () =>
    [
      ' - AXGroup id="CalculatorKeypadView"',
      ' - [1] AXButton id="Mode: basic; unitConversion: false"',
      ...displays[frame]!.map((value) => ' - AXStaticText = "‎' + value + '‎"'),
      ...keys
        .filter((key) => key !== (frame === 0 ? 'AllClear' : 'Clear'))
        .map((key) => ' - [' + (keys.indexOf(key) + frame * 10) + '] AXButton id="' + key + '"'),
    ].join('\n')
  w.invoke = async (id) => {
    assert.equal(keys[Number(id) - frame * 10], expected[frame])
    frame++
    return { dispatched: true }
  }
  const result = await desktopOperation(api, {
    ...safeClick,
    operation: 'calculate',
    argument: '12*3',
    result: 36,
  })
  assert.deepEqual(result, { status: 'verified', value: '36' })
  assert.equal(frame, 7)
})

test('TextEdit writes a fresh blank document only and does not execute embedded program text', async () => {
  const { api, app, calls, w, windows, state } = fakeApp('')
  const payload = '"); throw Error("not code"); //'
  app.pressKey = async (key, mods) => {
    assert.deepEqual([key, mods], ['n', ['command']])
    windows.push({ ...windows[0]!, windowId: 'new' })
    state.tree = ' - [2] AXTextArea valueWritable=true value="" id="First Text View"'
    return { dispatched: true }
  }
  w.setValue = async (id, value) => {
    assert.deepEqual([id, value], ['2', payload])
    state.tree =
      ' - [2] AXTextArea valueWritable=true = ' + JSON.stringify(value) + ' id="First Text View"'
    return { dispatched: true }
  }
  const code = desktopProgram(checkMac({ app: '文本编辑', operation: 'draft', argument: payload }))
  const run = new Function('cua', 'inspect', 'return (async()=>{' + code + '})()')
  let verified = false
  await run(api, (raw: string) => {
    verified = JSON.parse(raw).status === 'verified'
  })
  assert(verified)
  assert(!calls.includes('target w'))
})

test('manual editing in a newly created document aborts the write', async () => {
  const { api, app, calls, windows } = fakeApp(
    ' - [2] AXTextArea valueWritable=true = "typed" id="First Text View"',
  )
  app.pressKey = async () => {
    windows.push({ ...windows[0]!, windowId: 'new' })
    return { dispatched: true }
  }
  await assert.rejects(
    desktopOperation(api, { operation: 'draft', argument: 'test', appId: 'com.apple.TextEdit' }),
    /mac_not_empty/,
  )
  assert(!calls.some((x) => x.includes('=test')))
})

test('a Mac confirmation expires on stop, correction, or consumption', async () => {
  let writes = 0
  const mac = new MacController({
    async observeMac() {
      throw Error('unexpected observation')
    },
    async executeMac() {
      writes++
      return { status: 'verified', value: 'ok' }
    },
  })
  const original = await mac.propose(async () => localMac('123*456'))
  const latest = await mac.propose(async () => localMac('123*789'))
  await assert.rejects(mac.execute(original.id))
  await mac.execute(latest.id)
  await assert.rejects(mac.execute(latest.id))
  const cancelled = await mac.propose(async () => localMac('打开日历'))
  mac.stop()
  await assert.rejects(mac.execute(cancelled.id))
  assert.equal(writes, 1)
})
