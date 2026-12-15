import { resolve } from 'node:path'
import { z } from 'zod'
import { action, preview, type Action, type Kind } from './actions.ts'
import type { Observation } from './runtime.ts'

export const state = z.object({
  window: z.string().min(1),
  revision: z.string(),
  value: z.string(),
})
export const capabilities = z.object({
  platform: z.string(),
  sessionLocked: z.boolean().nullable(),
  permissions: z.object({ accessibility: z.boolean(), screenRecording: z.boolean() }),
})

type NativeApi = {
  getCapabilities(): Promise<z.infer<typeof capabilities>>
  getApp(selector: string): Promise<{
    getWindows(): Promise<
      Array<{ windowId: string; title: string; isOnScreen: boolean; onCurrentSpace: boolean | null }>
    >
    getWindow(id: string): Promise<{
      getAccessibilityTree(options: { details: boolean; showDiff: boolean }): Promise<string>
      setValue(id: string, value: string): Promise<{ dispatched: boolean }>
    }>
  }>
}
type Command = {
  app: string
  field: 'input' | 'draft'
  before?: Observation
  text?: string
}

// Serialized as a closed function for DSH's PTC runtime. Keep this function
// self-contained. Only this fixture can be addressed; the model never sees AX.
export async function fixtureOperation(cua: NativeApi, cmd: Command) {
  const cap = await cua.getCapabilities()
  if (cap.sessionLocked !== false || !cap.permissions.accessibility) throw Error('permission_required')
  const app = await cua.getApp(cmd.app)
  const matches = (await app.getWindows()).filter((w) => w.title === 'Skydive Lab A')
  const win = matches[0]
  if (matches.length !== 1 || !win?.isOnScreen || win.onCurrentSpace === false)
    throw Error('target_unavailable')
  const window = await app.getWindow(win.windowId)
  const tree = await window.getAccessibilityTree({ details: true, showDiff: false })
  const lines = tree.split('\n')
  // Understand both the bracketed and the numbered forms of a DSH AX row.
  const row = (id: string, role: string) => {
    const matched = lines.filter(
      (line) => line.includes(' id="skydive.' + id + '.A"') && line.includes(' ' + role + ' '),
    )
    if (matched.length !== 1) throw Error('ambiguous_control')
    return matched[0]!
  }
  const field = row(cmd.field, 'AXTextField')
  const id = field.match(/^\s*(?:- \[(\d+)\]|(\d+)) AXTextField /)
  if (!id || !field.includes(' valueWritable=true') || / disabled|SecureTextField/.test(field)) {
    throw Error('unavailable_field')
  }
  const value = field.match(/(?: value=| = )("(?:[^"\\]|\\.)*")/)
  if (!value) throw Error('unreadable_value')
  const input: string = JSON.parse(value[1]!)
  const answer = cmd.field === 'input' ? row('answer', 'AXStaticText') : ''
  const result = answer.match(/"([0-9]{1,8})"/)?.[1] ?? ''
  const observation = {
    window: win.windowId,
    revision: input,
    value: cmd.field === 'draft' ? input : result,
  }
  if (cmd.before) {
    const old = cmd.before
    if (
      old.window !== win.windowId ||
      old.revision !== input ||
      old.value !== observation.value ||
      typeof cmd.text !== 'string'
    )
      throw Error('stale_observation')
    const dispatched = await window.setValue((id[1] ?? id[2])!, cmd.text)
    if (!dispatched.dispatched) throw Error('not_dispatched')
  }
  return observation
}

export function fixtureProgram(kind: Kind, write?: { before: Observation; action: Action }) {
  const cmd: Command = {
    app: resolve('.local/Skydive Lab.app'),
    field: kind === 'multiply' ? 'input' : 'draft',
  }
  if (write) {
    const checked = action.parse(write.action)
    if (checked.kind !== kind) throw Error('wrong_target')
    cmd.text = preview(checked)
    cmd.before = state.parse(write.before)
  }
  return (
    'inspect(JSON.stringify(await (' +
    fixtureOperation.toString() +
    ')(cua,' +
    JSON.stringify(cmd) +
    ')))'
  )
}
