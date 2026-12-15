import { z } from 'zod'
import {
  applications,
  appNames,
  checkMac,
  describeMac,
  type AppName,
  type MacAction,
} from './mac-actions.ts'
import type { Scope } from './desktop.ts'
import type { MacResult } from './mac-controller.ts'

// Live aliases are local, explicit grants. An app selector never comes from the provider.
export type App = { name: string; id: string }
export const catalog: App[] = appNames.map((name) => ({ name, id: applications[name] }))
export const allowedName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}<>/\\"]+$/u)
export const commands = [
  'open',
  'calculate',
  'draft',
  'click',
  'fill',
  'scroll',
  'finish',
  'ask',
] as const
export const stepSchema = z.strictObject({
  operation: z.enum(commands),
  app: z.string().max(64),
  target: z.string().max(96),
  value: z.string().max(480),
})
export type Step = z.infer<typeof stepSchema>
export type LiveChoice = { step: Step; app: App; label: string; mac?: MacAction }
export interface LiveDriver {
  running(): Promise<App[]>
  prepare(choice: LiveChoice, signal: AbortSignal): Promise<Scope | undefined>
  run(choice: LiveChoice, scope: Scope | undefined, signal: AbortSignal): Promise<MacResult>
}

export function exposedApp(app: App) {
  // Keep privileged system surfaces, command interpreters and secret stores outside this tool.
  return (
    allowedName.safeParse(app.name).success &&
    /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(app.id) &&
    !/terminal|iterm|ghostty|\.warp\.|alacritty|kitty|scripteditor|automator|shortcuts|securityagent|systempreferences|loginwindow|keychain|password|bitwarden|authenticat|screen.?sharing|remote.?desktop|ssh|共享屏幕|终端|密码|钥匙串|系统设置|脚本编辑|远程桌面|com\.deepseek\.harness\.computer-use|com\.apple\.system/i.test(
      app.id + ' ' + app.name,
    )
  )
}

export function uniqueApps(extra: App[]): App[] {
  const result = new Map(catalog.map((a) => [a.name, a]))
  const ids = new Set(catalog.map((a) => a.id.toLowerCase()))
  for (const app of extra) {
    if (!exposedApp(app) || ids.has(app.id.toLowerCase()) || result.has(app.name)) continue
    ids.add(app.id.toLowerCase())
    result.set(app.name, app)
  }
  return [...result.values()]
}

export function liveTool(apps: readonly App[]) {
  return {
    type: 'function',
    function: {
      name: 'desktop_step',
      description:
        '一次只决定下一步，不要预先生成整串坐标。只操作获准应用。open 切换应用。click 用 target 指定屏幕上唯一控件完整名称。fill 用 target 指定一个空白字段名称、value 写入单行纯文本。scroll 的 value 是 up 或 down。calculate 在计算器执行，value 是一个二元算式，如 123*789。draft 使用文本编辑新建文稿，value 是文稿正文。finish 完成或回答看屏问题，ask 需要澄清，回答都放入 value。未使用字段填空字符串。',
      parameters: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: commands },
          app: { type: 'string', enum: ['', ...apps.map((a) => a.name)] },
          target: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['operation', 'app', 'target', 'value'],
        additionalProperties: false,
      },
    },
  }
}

export function checkStep(raw: unknown, apps: readonly App[]): LiveChoice {
  const step = stepSchema.parse(raw)
  const { operation, app: name, target, value } = step
  const app = apps.find((a) => a.name === name)
  if (!app || !exposedApp(app) || operation === 'finish' || operation === 'ask')
    throw Error('live_scope')
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target + value)) throw Error('invalid_tool_call')
  if ((operation === 'click' || operation === 'fill') !== !!target.trim())
    throw Error('invalid_tool_call')
  if (operation === 'click' || operation === 'fill') {
    // Use the same sensitive-control exclusions even for a newly selected application.
    checkMac({ operation: 'click', app: '访达', argument: target })
    if (
      /保存|购买|确定|关闭|授权|登录|密码|验证码|恢复|分享|新建付款|转发|发送|下载|同意|批准|删除|付款|erase|sign|permit|allow|continue|post|publish|download|approve|save|buy|secret|passcode|confirm|submit|close|remove|run|share|security|checkout|accept|decline|logout|^ok$/iu.test(
        target.normalize('NFKC'),
      )
    )
      throw Error('unsupported_click')
    if (operation === 'click' && value !== '') throw Error('invalid_tool_call')
    if (operation === 'fill' && (!value.trim() || value.length > 240)) throw Error('invalid_draft')
  }
  const known = catalog.find((a) => a.name === app.name && a.id === app.id)
  if (known && operation !== 'fill') {
    const mac = checkMac({
      operation,
      app: app.name as AppName,
      argument: operation === 'click' ? target : value,
    })
    return { step, app, mac, label: describeMac(mac) }
  }
  if (
    operation === 'fill' &&
    ['微信', 'QQ', 'ChatGPT', 'VS Code', 'DeepSeek Harness', 'XMind'].includes(name)
  )
    throw Error('open_only')
  if (operation === 'open' && !value) return { step, app, label: '切换到 ' + name }
  if (operation === 'scroll' && ['up', 'down'].includes(value))
    return { step, app, label: name + (value === 'up' ? ' · 向上滚动' : ' · 向下滚动') }
  if (operation === 'fill')
    return { step, app, label: name + ' · 空白字段「' + target + '」填入「' + value + '」' }
  if (operation === 'click') return { step, app, label: name + ' · 点击「' + target + '」' }
  throw Error('live_scope')
}

// Only exact spoken launch prefixes are eligible for speculative execution.
// A partial transcript may never write, click a control or submit data.
export function launchPrefix(text: string, apps: readonly App[]) {
  const phrase = text
    .trim()
    .replace(/^(?:请帮我|帮我|请|麻烦你)?\s*(?:先)?(?:打开|启动|切换到|切到)\s*/u, '')
  if (phrase === text.trim() || /不要|别|取消|等等|不用|不用了|停|不要了/u.test(phrase)) return
  const target = phrase.split(/(?:[，。！？,.、\s]|然后|接着|并且|并帮我|再帮我|帮我)/u)[0]
  return apps.find((a) => a.name.toLowerCase() === target?.toLowerCase())
}
export function stopPhrase(input: string) {
  return /^(?:请|先|马上|立即|好了)?(?:停止共享|结束共享|退出共享|结束实时模式|结束会话|关闭麦克风|停止|stop)[吧了！。,.，\s]*$/iu.test(
    input.trim(),
  )
}
export function interruption(input: string) {
  return /^(?:请|先|马上|立即)?(?:停|停下|停一下|暂停|暂停一下|别动|住手|取消|等一下|等一等|不要继续|停止操作|取消操作|打住|别继续)[吧了！。,.，\s]*$/u.test(
    input.trim(),
  )
}
export function automatic(step: Step, query: string) {
  const s = query.toLowerCase().replace(/\s+/gu, '')
  const name = step.app.toLowerCase().replace(/\s+/gu, '')
  if (
    /不要|不用|别|取消|停止|不想|无需|禁止|不许|不要再|不允许|暂缓|不打开|勿|别再|不要动|不需要|don['’]?t|never|nott?open/iu.test(
      s,
    )
  )
    return false
  if (step.operation === 'open')
    return ['打开', '切换到', '切到', '启动'].some((x) => s.includes(x + name))
  if (step.operation === 'calculate')
    return /计算|帮我算|算一下|乘以|加上|除以|减去|乘法|算式|\d[+*/×÷-]\d/u.test(s)
  return (
    step.operation === 'scroll' &&
    s.includes(name) &&
    s.includes(step.value === 'down' ? '向下' : '向上') &&
    /滚|滑/.test(s)
  )
}
