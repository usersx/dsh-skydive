import { z } from 'zod'
import { checkStep, type LiveChoice } from './live-actions.ts'
import { applications, arithmetic, checkMac, type MacAction } from './mac-actions.ts'

type Dispatch = { dispatched: boolean }
type WindowInfo = {
  windowId: string
  isOnScreen: boolean
  onCurrentSpace: boolean | null
  bounds: { width: number; height: number }
}
type AppWindow = {
  getAccessibilityTree(options: { details: boolean; showDiff: boolean }): Promise<string>
  invoke(id: string): Promise<Dispatch>
  setValue(id: string, value: string): Promise<Dispatch>
  scroll(options: {
    x: number
    y: number
    relative: true
    deltaLinesX: number
    deltaLinesY: number
  }): Promise<Dispatch>
}
export type DesktopApi = {
  getCapabilities(): Promise<{ permissions: { accessibility: boolean }; sessionLocked: boolean | null }>
  listApps(): Promise<{ id: string; pid?: number }[]>
  getApp(id: string): Promise<{
    activate(): Promise<Dispatch>
    getWindows(): Promise<WindowInfo[]>
    getWindow(id: string): Promise<AppWindow>
    pressKey(key: string, modifiers: string[]): Promise<Dispatch>
  }>
}

export const scopeSchema = z.object({ window: z.string(), pid: z.number(), revision: z.string() })
export type Scope = z.infer<typeof scopeSchema>
type Input = {
  appId: string
  operation: MacAction['operation'] | 'fill'
  content?: string
  argument: string
  result?: number
  before?: Scope
}

// This self-contained function runs inside DSH's retained CUA runtime.
// The host creates the fixed call. Only the validated parameters are data.
// UI contents stay local. No raw tree, document or other app list is returned.
export async function desktopOperation(cua: DesktopApi, input: Input) {
  const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
  const checkAccess = async () => {
    const caps = await cua.getCapabilities()
    if (caps.sessionLocked !== false || !caps.permissions.accessibility)
      throw Error('mac_access_required')
  }
  const running = async () =>
    (await cua.listApps()).filter((x) => x.id.toLowerCase() === input.appId.toLowerCase())
  const pid = async () => {
    const apps = await running()
    if (apps.length !== 1 || !apps[0]?.pid) throw Error('mac_not_running')
    return apps[0].pid
  }
  const { operation, argument, before } = input
  const targeted = operation === 'click' || operation === 'scroll' || operation === 'fill'
  await checkAccess()
  if (targeted) {
    const current = await pid()
    if (before && current !== before.pid) throw Error('mac_changed')
  }
  const app = await cua.getApp(input.appId)
  const visible = async () =>
    (await app.getWindows()).filter(
      (w) => w.isOnScreen && w.onCurrentSpace !== false && w.bounds.width > 100 && w.bounds.height > 80,
    )
  const read = (w: AppWindow) => w.getAccessibilityTree({ details: true, showDiff: false })
  const element = (line: string) => {
    const m = line.match(/^\s*(?:- \[(\d+)\]|(\d+)) AX/)
    if (!m || /\bdisabled\b|AXSecureTextField/.test(line)) throw Error('mac_control_unavailable')
    return (m[1] ?? m[2])!
  }
  const one = (lines: string[]) => {
    if (lines.length !== 1) throw Error('mac_control_unavailable')
    return element(lines[0]!)
  }
  const assertSent = (r: Dispatch) => {
    if (!r.dispatched) throw Error('mac_not_dispatched')
  }
  if (targeted) {
    const windows = await visible()
    const meta = windows[0]
    if (!meta || windows.length !== 1) throw Error('mac_ambiguous_window')
    const w = await app.getWindow(meta.windowId)
    const tree = await read(w)
    if (!tree || /AXSecureTextField|AXSheet|AXDialog|AXSystemDialog/.test(tree))
      throw Error('mac_protected')
    const label = JSON.stringify(argument)
    // Only semantic controls from the fresh tree may be invoked. Do not
    // convert shared-display pixels into unscoped global mouse events.
    const named = (line: string) => {
      if (/subrole=(?!AXSearchField\b)/.test(line) || line.includes(' disabled')) return false
      const names = [...line.matchAll(/ (?:description=|placeholder=)?("(?:[^"\\]|\\.)*")/g)]
      return names.some((match) => match[1] === label && !line.slice(0, match.index).endsWith(' ='))
    }
    const button =
      operation === 'click'
        ? one(
            tree
              .split('\n')
              .filter(
                (line) =>
                  / AX(?:Button|RadioButton|CheckBox|Link|MenuButton|PopUpButton|Tab) /.test(line) &&
                  named(line),
              ),
          )
        : undefined
    const emptyField =
      operation === 'fill'
        ? one(
            tree
              .split('\n')
              .filter(
                (line) =>
                  / AX(?:TextField|TextArea|ComboBox) /.test(line) &&
                  named(line) &&
                  line.includes(' value=""') &&
                  line.includes(' valueWritable=true') &&
                  !/password|secure|credential|验证码|密码|密钥|令牌|身份验证|token|cvv|pin\b/i.test(
                    line,
                  ),
              ),
          )
        : undefined
    // A short-lived observation stamp, not an authorization token.
    let hash = 2166136261
    for (let i = 0; i < tree.length; i++) hash = Math.imul(hash ^ tree.charCodeAt(i), 16777619)
    const scope = { window: meta.windowId, pid: await pid(), revision: String(hash >>> 0) }
    if (!before) return scope
    if (before.window !== scope.window || before.pid !== scope.pid || before.revision !== scope.revision)
      throw Error('mac_changed')
    if (emptyField) {
      if (!input.content) throw Error('mac_control_unavailable')
      assertSent(await w.setValue(emptyField, input.content))
      const rows = (await read(w))
        .split('\n')
        .filter(
          (line) =>
            / AX(?:TextField|TextArea|ComboBox) /.test(line) &&
            named(line) &&
            line.includes(' = ' + JSON.stringify(input.content)),
        )
      return rows.length === 1
        ? { status: 'verified', value: '已核验字段值' }
        : { status: 'dispatched', value: '已派发输入，未能核验' }
    }
    if (button) assertSent(await w.invoke(button))
    else
      assertSent(
        await w.scroll({
          x: 500,
          y: 500,
          relative: true,
          deltaLinesX: 0,
          deltaLinesY: argument === 'up' ? 6 : -6,
        }),
      )
    return { status: 'dispatched', value: operation === 'click' ? '已派发点击' : '已派发滚动' }
  }

  // Foreground activation is explicit in the local preview.
  // DSH reports dispatched=false when the app is already in front.
  await app.activate()
  if (operation === 'open') {
    await pid()
    return { status: 'verified', value: '应用正在运行' }
  }
  if (operation === 'calculate') {
    const buttonIds: Record<string, string> = {
      0: 'Zero',
      1: 'One',
      2: 'Two',
      3: 'Three',
      4: 'Four',
      5: 'Five',
      6: 'Six',
      7: 'Seven',
      8: 'Eight',
      9: 'Nine',
      '+': 'Add',
      '-': 'Subtract',
      '*': 'Multiply',
      '/': 'Divide',
      '=': 'Equals',
    }
    const windows = await visible()
    const meta = windows[0]
    if (!meta || windows.length !== 1) throw Error('mac_ambiguous_window')
    const w = await app.getWindow(meta.windowId)
    let tree = await read(w)
    const display = (s: string) =>
      s
        .split('\n')
        .filter((l) => l.includes(' AXStaticText '))
        .map((l) =>
          l
            .match(/ = "([^"]+)"/)?.[1]
            ?.replace(/[\s,\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
            .replace(/−/g, '-'),
        )
        .filter((v): v is string => !!v)
    const keypad = (s: string) => {
      if (
        !s.includes('id="CalculatorKeypadView"') ||
        !s.includes('id="Mode: basic; unitConversion: false"')
      )
        throw Error('mac_basic_required')
    }
    keypad(tree)
    const pick = (s: string, name: string) =>
      one(s.split('\n').filter((l) => l.includes(' AXButton ') && l.includes(' id="' + name + '"')))
    const normalized = (s: string) => display(s).at(-1)?.replace(/×/g, '*').replace(/÷/g, '/')
    // In an unfinished expression C clears just the last operand. It then
    // becomes AC. Re-observe that layout instead of reusing the old element.
    for (const ch of argument + '=') pick(tree, buttonIds[ch]!)
    if (!tree.includes(' id="AllClear"')) {
      assertSent(await w.invoke(pick(tree, 'Clear')))
      tree = await read(w)
      keypad(tree)
    }
    if (normalized(tree) !== '0' || display(tree).length !== 1) {
      assertSent(await w.invoke(pick(tree, 'AllClear')))
      tree = await read(w)
    }
    let partial = ''
    for (const symbol of argument + '=') {
      keypad(tree)
      if (normalized(tree) !== (partial || '0')) throw Error('mac_calc_changed')
      assertSent(await w.invoke(pick(tree, buttonIds[symbol]!)))
      if (symbol !== '=') {
        partial += symbol
        tree = await read(w)
      }
    }
    for (let i = 0; i < 6; i++) {
      const lines = display(await read(w))
      const expression = lines.at(-2)?.replace(/×/g, '*').replace(/÷/g, '/').replace(/=$/, '')
      const value = lines.at(-1) ?? ''
      if (
        expression === argument &&
        /^-?\d+(\.\d+)?$/.test(value) &&
        input.result !== undefined &&
        Math.abs(Number(value) - input.result) <=
          (Number.isInteger(input.result)
            ? 0
            : Math.max(1e-10, 0.51 * 10 ** -Math.max(5, value.split('.')[1]?.length ?? 0)))
      ) {
        return { status: 'verified', value }
      }
      await wait(80)
    }
    throw Error('mac_result_unknown')
  }
  if (operation === 'draft') {
    const start = new Set((await app.getWindows()).map((w) => w.windowId))
    assertSent(await app.pressKey('n', ['command']))
    for (let i = 0; i < 20; i++) {
      await wait(100)
      const created = (await visible()).filter((w) => !start.has(w.windowId))
      if (created.length > 1) throw Error('mac_ambiguous_window')
      if (!created[0]) continue
      const w = await app.getWindow(created[0].windowId)
      const tree = await read(w)
      const fields = tree
        .split('\n')
        .filter((l) => l.includes(' AXTextArea ') && l.includes(' id="First Text View"'))
      if (!fields.length) continue
      const id = one(fields)
      if (
        !fields[0]!.includes('valueWritable=true') ||
        !fields[0]!.includes(' value=""') ||
        tree.includes('AXSheet')
      )
        throw Error('mac_not_empty')
      assertSent(await w.setValue(id, argument))
      for (let i = 0; i < 4; i++) {
        const updated = (await read(w))
          .split('\n')
          .filter((l) => l.includes(' AXTextArea ') && l.includes(' id="First Text View"'))
        if (updated.length === 1 && updated[0]!.includes(' = ' + JSON.stringify(argument)))
          return { status: 'verified', value: '新文稿已核验' }
        await wait(80)
      }
      throw Error('mac_result_unknown')
    }
    throw Error('mac_no_document')
  }
  throw Error('mac_unknown_operation')
}

export function desktopProgram(action: MacAction, before?: Scope) {
  const { kind, ...params } = action
  if (kind !== 'mac') throw Error('wrong_target')
  const { app, operation, argument } = checkMac(params)
  const input: Input = { operation, appId: applications[app], argument }
  if (operation === 'calculate') input.result = arithmetic(argument).result
  if (before) input.before = scopeSchema.parse(before)
  return (
    'inspect(JSON.stringify(await (' +
    desktopOperation.toString() +
    ')(cua,' +
    JSON.stringify(input) +
    ')))'
  )
}

export function liveProgram(choice: LiveChoice, before?: Scope) {
  const { step, app, mac } = checkStep(choice.step, [choice.app])
  if (mac) return desktopProgram(mac, before)
  if (!['open', 'scroll', 'click', 'fill'].includes(step.operation)) throw Error('live_scope')
  const input: Input = {
    appId: app.id,
    operation: step.operation as Input['operation'],
    argument: step.target || step.value,
    content: step.operation === 'fill' ? step.value : undefined,
  }
  if (before) input.before = scopeSchema.parse(before)
  return (
    'inspect(JSON.stringify(await (' +
    desktopOperation.toString() +
    ')(cua,' +
    JSON.stringify(input) +
    ')))'
  )
}
