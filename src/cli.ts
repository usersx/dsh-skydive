import { readFile, stat } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { Controller, LocalWindow } from './runtime.ts'
import { CuaConnection, type Consent } from './cua.ts'
import { RealtimeTurn, connectQwen } from './qwen.ts'
import { streamSample } from './audio.ts'
import { expected, preview, type Action, type Kind } from './actions.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pcm: { type: 'string' },
    jpeg: { type: 'string' },
    vad: { type: 'boolean' },
    draft: { type: 'boolean' },
    sandbox: { type: 'boolean' },
    native: { type: 'boolean' },
    text: { type: 'string' },
  },
})
const mode = positionals[0]
const kind: Exclude<Kind, 'mac'> = values.draft ? 'draft' : 'multiply'
const lifetime = new AbortController()
process.once('SIGINT', () => lifetime.abort())

async function ask(prompt: string, signal: AbortSignal) {
  if (!process.stdin.isTTY) return ''
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  rl.on('SIGINT', () => lifetime.abort())
  try {
    return (await rl.question(prompt, { signal: AbortSignal.any([lifetime.signal, signal]) })).trim()
  } finally {
    rl.close()
  }
}

const consent: Consent = async (question, labels, signal) => {
  const text = [question, ...labels.map((v, i) => String(i + 1) + '  ' + v)].join('\n')
  console.log(text.replace(/[^\P{Cc}\n]/gu, ''))
  const answer = await ask('输入授权选项序号，直接回车拒绝 > ', signal)
  return /^[1-9]$/.test(answer) ? labels[Number(answer) - 1] : undefined
}

async function sample(path: string, max: number) {
  const file = await stat(path)
  if (!file.isFile() || file.size > max || !file.size) throw Error('invalid_sample')
  return readFile(path)
}

async function qwen(signal: AbortSignal) {
  if ((!values.pcm && (values.vad || values.jpeg)) || (values.pcm && values.text !== undefined)) {
    throw Error('incompatible_inputs')
  }
  const pcm = values.pcm ? await sample(values.pcm, 28 * 32000) : undefined
  const jpeg = values.jpeg ? await sample(values.jpeg, 500000) : undefined
  const local = new AbortController()
  try {
    signal.throwIfAborted()
    const turn = new RealtimeTurn(connectQwen(process.env.DASHSCOPE_API_KEY ?? ''), {
      kind,
      mode: values.vad ? 'server_vad' : 'manual',
      signal: AbortSignal.any([signal, local.signal]),
    })
    await turn.ready
    if (pcm) return await streamSample(turn, pcm, signal, { vad: !!values.vad, jpeg })
    turn.text(values.text ?? (kind === 'multiply' ? '请计算 123 乘以 789' : '在草稿中填入周四'))
    return await turn.result
  } finally {
    local.abort()
  }
}

async function main() {
  if (!['demo', 'cua', 'qwen'].includes(mode ?? '') || positionals.length !== 1) {
    throw Error('expected_demo_cua_or_qwen')
  }
  const globalSignal = lifetime.signal
  if (values.native && values.sandbox) throw Error('incompatible_targets')
  const native = mode === 'cua' || values.native || values.sandbox
  const cua = native
    ? await CuaConnection.open({ consent: values.native ? consent : undefined, signal: globalSignal })
    : undefined
  let controller: Controller | undefined
  try {
    if (cua) {
      const ref = await cua.reference(globalSignal)
      await cua.probe(globalSignal)
      await cua.reset(globalSignal)
      const status = await cua.capabilities(globalSignal)
      console.log(
        JSON.stringify(
          {
            tools: cua.tools,
            hasWindowAPI: ref.includes('getWindow'),
            runtime: 'ok',
            reset: 'ok',
            ...status,
            ...(mode === 'cua' && status.platform === 'macos'
              ? { calculatorFound: await cua.discoverCalculator(globalSignal) }
              : {}),
          },
          null,
          2,
        ),
      )
      if (mode === 'cua') return
      if (values.native && (status.sessionLocked !== false || !status.permissions.accessibility))
        throw Error('permission_required')
      if (values.native && !process.stdin.isTTY) throw Error('interactive_consent_required')
    }
    const target =
      values.sandbox && cua
        ? (await cua.simulations(globalSignal))[kind]
        : (cua?.fixture(kind) ?? new LocalWindow(kind))
    const ctl = (controller = new Controller(target))
    globalSignal.addEventListener('abort', () => ctl.stop(), { once: true })
    globalSignal.throwIfAborted()
    if (mode === 'demo') {
      const old = await ctl.propose(async () =>
        kind === 'multiply' ? { kind, left: 123, right: 456 } : { kind, value: '周三' },
      )
      const late = Promise.withResolvers<boolean>()
      const pending = ctl.approve(old.id, late.promise)
      console.log('旧提议', preview(old.action))
      ctl.stop()
      late.resolve(true)
      if ((await pending) !== 'blocked') throw Error('old_action_not_blocked')
      console.log('改口后已拦截迟到的确认')
    }
    const ticket = await ctl.propose(async (signal): Promise<Action> => {
      if (mode !== 'qwen')
        return kind === 'multiply' ? { kind, left: 123, right: 789 } : { kind, value: '周四' }
      const proposal = await qwen(signal)
      console.log('实时事件耗时（毫秒）', JSON.stringify(proposal.timings))
      return proposal.action
    })
    console.log(
      values.sandbox ? 'DSH 沙箱窗口 A' : cua ? 'Skydive Lab A' : '本地模拟窗口 A',
      '· 待确认',
      preview(ticket.action),
    )
    const allowed =
      !values.native ||
      (await ask('仅写入测试窗口 A。输入 yes 确认，其他输入取消 > ', globalSignal)) === 'yes'
    const outcome = await ctl.approve(ticket.id, allowed)
    if (outcome === 'verified') console.log('读回核对成功', expected(ticket.action))
    else {
      console.log(outcome === 'blocked' ? '未派发' : '结果未知，请检查目标窗口。不会自动重试。')
      if (allowed) process.exitCode = 1
    }
  } finally {
    controller?.stop()
    await cua?.close()
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : ''
  console.error('检查失败', /^[A-Za-z0-9_]{1,64}$/.test(message) ? message : 'check_environment')
  process.exitCode = 1
})
