import { z } from 'zod'

// Local application catalog. Never pass an arbitrary selector or path from the model to macOS.
export const applications = {
  计算器: 'com.apple.calculator',
  文本编辑: 'com.apple.TextEdit',
  访达: 'com.apple.finder',
  日历: 'com.apple.iCal',
  备忘录: 'com.apple.Notes',
  提醒事项: 'com.apple.reminders',
  时钟: 'com.apple.clock',
  地图: 'com.apple.Maps',
  词典: 'com.apple.Dictionary',
  预览: 'com.apple.Preview',
  音乐: 'com.apple.Music',
  照片: 'com.apple.Photos',
  邮件: 'com.apple.mail',
  Safari: 'com.apple.Safari',
  Chrome: 'com.google.Chrome',
  天气: 'com.apple.weather',
  Pages: 'com.apple.iWork.Pages',
  无边记: 'com.apple.freeform',
  微信: 'com.tencent.xinWeChat',
  QQ: 'com.tencent.qq',
  ChatGPT: 'com.openai.codex',
  'VS Code': 'com.microsoft.VSCode',
  'DeepSeek Harness': 'com.deepseek.dsh',
  XMind: 'org.xmind.cathy.application',
  Numbers: 'com.apple.iWork.Numbers',
  Keynote: 'com.apple.iWork.Keynote',
} as const
export type AppName = keyof typeof applications
export const appNames = Object.keys(applications) as AppName[]
export const macParameters = z.strictObject({
  operation: z.enum(['open', 'calculate', 'draft', 'click', 'scroll']),
  app: z.enum(appNames),
  argument: z
    .string()
    .max(240)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u),
})
export type MacAction = Readonly<z.infer<typeof macParameters> & { kind: 'mac' }>
export const macDescription =
  '操作用户的 Mac。open 打开或切换到目录中的应用，argument 为空字符串。calculate 在计算器执行一次四则运算，argument 如 123*789。draft 在文本编辑新建文稿，argument 是要写入的文字。click 按明确名称点击一个可见按钮，argument 只填原始按钮标题。scroll 在指定应用滚动，argument 为 up 或 down。若要求打开计算器并计算，直接返回 calculate。若要求打开文本编辑并写入，直接返回 draft。不要猜测应用、数值或控件名称。'

export function arithmetic(value: string) {
  const [, a, op, b] = value.match(/^\s*(\d{1,6})\s*([+×*/÷−-])\s*(\d{1,6})\s*=?\s*$/) ?? []
  if (!a || !op || !b) throw Error('invalid_calculation')
  const x = Number(a),
    y = Number(b)
  const operator = op.replace('×', '*').replace('÷', '/').replace('−', '-')
  if (operator === '/' && y === 0) throw Error('invalid_calculation')
  const result = operator === '+' ? x + y : operator === '-' ? x - y : operator === '*' ? x * y : x / y
  return { expression: String(x) + operator + String(y), result }
}

const forbidden =
  /发送|删除|移到废纸篓|清空|付款|购买|下单|支付|转账|转移|抹掉|确认|允许|同意|授权|登录|退出|提交|安装|卸载|重置|更新|共享|发布|上传|密码|执行|运行|send|delete|trash|erase|empty|pay|buy|order|transfer|confirm|allow|grant|accept|agree|sign in|log in|submit|install|remove|reset|update|share|publish|upload|password|run|execute/i
export function checkMac(input: unknown): MacAction {
  const { operation, app, argument: raw } = macParameters.parse(input)
  if (
    operation !== 'open' &&
    ['微信', 'QQ', 'ChatGPT', 'VS Code', 'DeepSeek Harness', 'XMind'].includes(app)
  )
    throw Error('open_only')
  let argument = raw.trim()
  if (operation === 'open' && argument) throw Error('invalid_app_argument')
  if (operation === 'calculate') {
    if (app !== '计算器') throw Error('invalid_calculation')
    argument = arithmetic(argument).expression
  }
  if (operation === 'draft' && (app !== '文本编辑' || !argument)) throw Error('invalid_draft')
  if (
    operation === 'click' &&
    (!argument || argument.length > 60 || forbidden.test(argument.normalize('NFKC')))
  )
    throw Error('unsupported_click')
  if (operation === 'scroll' && !['up', 'down'].includes(argument)) throw Error('unsupported_scroll')
  return Object.freeze({ kind: 'mac', operation, app, argument })
}

export function describeMac(intent: MacAction) {
  const { app, argument, operation } = intent
  switch (operation) {
    case 'open':
      return '打开并切换到 ' + app
    case 'calculate':
      return '系统计算器 · 清除当前算式并计算 ' + argument.replace('*', ' × ').replace('/', ' ÷ ')
    case 'draft':
      return '文本编辑 · 新建未保存的文稿并写入「' + argument + '」'
    case 'click':
      return app + ' · 点击按钮「' + argument + '」'
    case 'scroll':
      return app + ' · ' + (argument === 'up' ? '向上' : '向下') + '滚动'
  }
}

export function localMac(text: string): MacAction {
  const directive = text.trim().replace(/^(请帮我|帮我|请)\s*/, '')
  const literal = directive.match(/^(?:新建文稿|写草稿|在文本编辑中写入)[：:\s]+(.+)$/)
  if (literal) return checkMac({ operation: 'draft', app: '文本编辑', argument: literal[1] })
  const query = directive.replace(/[。！]$/, '')
  const open = query.match(/^(?:打开|切换到|启动)\s*(.+)$/)
  if (open) {
    const requested = open[1]!.trim().toLowerCase()
    const app = appNames.find((n) => n.toLowerCase() === requested)
    if (!app) throw Error('unsupported_application')
    return checkMac({ operation: 'open', app, argument: '' })
  }
  const click = query.match(/^在(.+?)(?:中|里)?点击[「“]?(.+?)[」”]?$/)
  if (click) return checkMac({ operation: 'click', app: click[1]?.trim(), argument: click[2] })
  const scroll = query.match(/^在(.+?)(?:中|里)?向(上|下)滚动$/)
  if (scroll)
    return checkMac({
      operation: 'scroll',
      app: scroll[1]?.trim(),
      argument: scroll[2] === '上' ? 'up' : 'down',
    })
  const arg = query
    .replace(/^(用(?:系统)?计算器)?(?:计算|算一下|算)?\s*/, '')
    .replace(/乘以|乘/, '*')
    .replace(/除以/, '/')
    .replace(/加上|加/, '+')
    .replace(/减去|减/, '-')
  return checkMac({ operation: 'calculate', app: '计算器', argument: arg })
}
