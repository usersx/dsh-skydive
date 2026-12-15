import { liveProgram } from './desktop.ts'
import { uniqueApps, type LiveChoice } from './live-actions.ts'
import { desktopProgram, scopeSchema, type Scope } from './desktop.ts'
import type { MacAction } from './mac-actions.ts'
import { mkdtemp, mkdir, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { setTimeout as sleep } from 'node:timers/promises'
import { capabilities, state, fixtureProgram } from './native.ts'
import { action, type Kind } from './actions.ts'
import type { Target } from './runtime.ts'

const required = ['cua_get_api_reference', 'cua_run_code', 'cua_reset']
const decision = z.object({
  message: z.string().max(4096),
  requestedSchema: z.object({
    properties: z.object({
      decision: z.object({ type: z.literal('string'), enum: z.array(z.string().max(256)).max(8) }),
    }),
  }),
})
export type Consent = (
  question: string,
  labels: readonly string[],
  signal: AbortSignal,
) => Promise<string | undefined>

export type CuaLaunch = { command: string; args: string[] }

export function launchConfig(bin = process.env.DSH_BIN): CuaLaunch {
  if (bin) {
    if (!isAbsolute(bin)) throw Error('absolute_dsh_bin_required')
    return { command: bin, args: ['--profile', 'cua-mcp'] }
  }
  const root = resolve('.local/host/node_modules')
  return {
    command: join(root, 'node-bin-darwin-arm64/bin/node'),
    args: [join(root, '@deepseek-ai/dsh/lib/bin.js'), '--profile', 'cua-mcp'],
  }
}

export class CuaConnection {
  readonly #client: Client
  readonly #home: string
  readonly #transport: StdioClientTransport
  readonly tools: readonly string[]
  #closed = false

  private constructor(client: Client, home: string, transport: StdioClientTransport, tools: string[]) {
    this.#client = client
    this.#home = home
    this.#transport = transport
    this.tools = Object.freeze(tools)
  }

  static async open(options: { launch?: CuaLaunch; consent?: Consent; signal?: AbortSignal } = {}) {
    const launch = options.launch ?? launchConfig()
    if (!isAbsolute(launch.command)) throw Error('absolute_dsh_bin_required')
    try {
      await access(launch.command)
    } catch {
      throw Error('dsh_not_installed')
    }
    const home = await mkdtemp(join(process.env.SKYDIVE_CUA_PARENT || tmpdir(), 'skydive-cua-'))
    const cwd = join(home, 'workspace')
    const client = new Client(
      { name: 'dsh-skydive', version: '0.0.1' },
      {
        capabilities: { elicitation: { form: {} } },
      },
    )
    client.setRequestHandler(ElicitRequestSchema, async (request, { signal }) => {
      const parsed = decision.safeParse(request.params)
      if (!parsed.success || !options.consent) return { action: 'decline' as const }
      const labels = parsed.data.requestedSchema.properties.decision.enum
      const accepted = await options.consent(parsed.data.message, Object.freeze(labels), signal)
      if (!signal.aborted && accepted && labels.includes(accepted)) {
        return { action: 'accept' as const, content: { decision: accepted } }
      }
      return { action: 'decline' as const }
    })
    // The SDK inherits a small platform allowlist. Do not spread process.env here.
    const transport = new StdioClientTransport({
      ...launch,
      cwd,
      stderr: 'pipe',
      env: {
        DSH_HOME: home,
        DSH_CUA_WORKSPACE: cwd,
        DSH_CUA_CONSENT: 'elicit',
        PATH: dirname(launch.command) + ':' + (process.env.PATH ?? '/usr/bin:/bin'),
        DSH_PERMISSION_MODE: 'workspace-write',
      },
    })
    transport.stderr?.on('data', () => {})
    try {
      await mkdir(cwd)
      const timeout = { timeout: 20_000, signal: options.signal }
      await client.connect(transport, timeout)
      const { tools } = await client.listTools({}, timeout)
      const names = tools.map((t) => t.name)
      if (!required.every((name) => names.includes(name))) throw Error('missing_cua_tools')
      return new CuaConnection(client, home, transport, names)
    } catch (err) {
      await client.close().catch(() => {})
      await rm(home, { recursive: true, force: true })
      if (err instanceof Error && err.message === 'missing_cua_tools') throw err
      throw Error('cua_startup_failed')
    }
  }

  async #tool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    if (this.#closed) throw Error('cua_closed')
    signal.throwIfAborted()
    const result = await this.#client.callTool({ name, arguments: args }, undefined, {
      signal,
      timeout: 80_000,
    })
    if (result.isError) {
      const detail = JSON.stringify(result.content)
      const reason = detail.match(
        /\b(mac_(?:changed|access_required|not_running|ambiguous_window|protected|control_unavailable|not_dispatched|result_unknown|basic_required|not_empty|no_document|calc_changed))\b/,
      )?.[1]
      if (reason) throw Error(reason)
      if (detail.includes('sandbox-unavailable')) throw Error('cua_sandbox_unavailable')
      if (/denied|declined|not authorized/i.test(detail)) throw Error('cua_consent_denied')
      throw Error('cua_operation_failed')
    }
    const blocks = z.array(z.object({ type: z.literal('text'), text: z.string() })).parse(result.content)
    return blocks.map((b) => b.text).join('\n')
  }

  async reference(signal = AbortSignal.timeout(10_000)) {
    return this.#tool('cua_get_api_reference', {}, signal)
  }

  async reset(signal = AbortSignal.timeout(10_000)) {
    await this.#tool('cua_reset', {}, signal)
  }

  async probe(signal = AbortSignal.timeout(15_000)) {
    const marker = 'SKYDIVE_PROBE_OK'
    const result = await this.#tool(
      'cua_run_code',
      {
        description: 'Check isolated DSH runtime without accessing applications',
        code: 'inspect("SKYDIVE_PROBE_OK")',
        timeoutMs: 8000,
      },
      signal,
    )
    if (!result.includes(marker)) throw Error('cua_probe_failed')
  }

  async capabilities(signal = AbortSignal.timeout(15_000)) {
    const result = await this.#tool(
      'cua_run_code',
      {
        description: 'Read DSH permission flags without inspecting windows',
        code: 'inspect(JSON.stringify(await cua.getCapabilities()))',
        timeoutMs: 12_000,
      },
      signal,
    )
    return capabilities.parse(JSON.parse(result.trim()))
  }

  async discoverCalculator(signal = AbortSignal.timeout(12_000)) {
    const result = await this.#tool(
      'cua_run_code',
      {
        description: 'Check whether the system calculator is installed',
        code: 'inspect(JSON.stringify((await cua.findApps("Calculator")).some(app => app.id === "com.apple.calculator")))',
        timeoutMs: 10_000,
      },
      signal,
    )
    return z.boolean().parse(JSON.parse(result.trim()))
  }

  // An independent, in-memory target inside the real DSH program runtime.
  // It issues no UI requests. A reset, lost context or stale revision fails closed.
  async simulations(signal: AbortSignal) {
    await this.#tool(
      'cua_run_code',
      {
        description: 'Initialize isolated calculator and draft simulation',
        code: 'var skydiveLab = { multiply:{window:"calc-A",revision:"0",value:""}, draft:{window:"draft-A",revision:"0",value:""} }; inspect("OK")',
      },
      signal,
    )
    const make = (kind: Exclude<Kind, 'mac'>): Target => {
      const slot = kind === 'multiply' ? 'skydiveLab.multiply' : 'skydiveLab.draft'
      return {
        kind,
        observe: async (readSignal) => {
          const raw = await this.#tool(
            'cua_run_code',
            {
              description: 'Read back isolated simulated window state',
              code: 'inspect(JSON.stringify(' + slot + '))',
            },
            readSignal,
          )
          return state.parse(JSON.parse(raw.trim()))
        },
        apply: async (before, proposal, writeSignal) => {
          const checked = action.parse(proposal)
          if (checked.kind === 'mac' || checked.kind !== kind) throw Error('wrong_target')
          const value =
            checked.kind === 'multiply'
              ? 'String(' + checked.left + ' * ' + checked.right + ')'
              : JSON.stringify(checked.value)
          const result = await this.#tool(
            'cua_run_code',
            {
              description: 'Apply confirmed operation to isolated simulated window',
              code:
                '{ const s = ' +
                slot +
                '; if (s.revision !== ' +
                JSON.stringify(before.revision) +
                ') throw Error("stale"); s.value = ' +
                value +
                '; s.revision = String(Number(s.revision) + 1); inspect("APPLIED") }',
            },
            writeSignal,
          )
          if (result.trim() !== 'APPLIED') throw Error('unverified_dispatch')
        },
      }
    }
    return { multiply: make('multiply'), draft: make('draft') }
  }

  async #macProgram(intent: MacAction, before: Scope | undefined, signal: AbortSignal) {
    const raw = await this.#tool(
      'cua_run_code',
      {
        description: 'Operate the selected Mac application with confirmed parameters',
        code: desktopProgram(intent, before),
        timeoutMs: 75000,
      },
      signal,
    )
    return JSON.parse(raw.trim())
  }

  async observeMac(intent: MacAction, signal: AbortSignal) {
    if (intent.operation !== 'click' && intent.operation !== 'scroll') throw Error('not_observable')
    return scopeSchema.parse(await this.#macProgram(intent, undefined, signal))
  }

  async executeMac(intent: MacAction, before: Scope | undefined, signal: AbortSignal) {
    if ((intent.operation === 'click' || intent.operation === 'scroll') && !before)
      throw Error('mac_changed')
    const outcome = await this.#macProgram(intent, before, signal)
    return z
      .object({ status: z.enum(['verified', 'dispatched']), value: z.string().max(100) })
      .parse(outcome)
  }

  async running() {
    const raw = await this.#tool(
      'cua_run_code',
      {
        description: 'List local application names for the scope selector',
        code: 'inspect(JSON.stringify((await cua.listApps()).map(a=>({name:a.displayName,id:a.id}))))',
        timeoutMs: 12000,
      },
      AbortSignal.timeout(15000),
    )
    return uniqueApps(
      z.array(z.object({ id: z.string(), name: z.string() })).parse(JSON.parse(raw.trim())),
    )
  }

  async prepare(choice: LiveChoice, signal: AbortSignal) {
    if (!['click', 'fill', 'scroll'].includes(choice.step.operation)) return
    const raw = await this.#tool(
      'cua_run_code',
      {
        description: 'Locate a unique accessible control in the selected app',
        code: liveProgram(choice),
        timeoutMs: 75000,
      },
      signal,
    )
    return scopeSchema.parse(JSON.parse(raw.trim()))
  }
  async run(choice: LiveChoice, before: Scope | undefined, signal: AbortSignal) {
    if (['click', 'scroll', 'fill'].includes(choice.step.operation) && !before)
      throw Error('mac_changed')
    const raw = await this.#tool(
      'cua_run_code',
      {
        description: 'Perform one approved action in the selected Mac app',
        code: liveProgram(choice, before),
        timeoutMs: 75000,
      },
      signal,
    )
    return z
      .object({ status: z.enum(['verified', 'dispatched']), value: z.string().max(100) })
      .parse(JSON.parse(raw.trim()))
  }

  fixture(kind: Kind): Target {
    if (kind === 'mac') throw Error('wrong_target')

    const run = async (code: string, signal: AbortSignal) => {
      const raw = await this.#tool(
        'cua_run_code',
        {
          description: 'Access the isolated Skydive Lab test window',
          code,
          timeoutMs: 20_000,
        },
        signal,
      )
      return state.parse(JSON.parse(raw.trim()))
    }
    return {
      kind,
      observe: (signal) => run(fixtureProgram(kind), signal),
      apply: async (before, action, signal) => {
        await run(fixtureProgram(kind, { before, action }), signal)
        // The fixture computes on its next display tick. Only observations
        // may be repeated, never the original write.
        if (kind === 'multiply') await sleep(150, undefined, { signal })
      },
    }
  }

  async close() {
    if (this.#closed) return
    this.#closed = true
    try {
      await this.#client.close()
    } finally {
      await this.#transport.close()
      await rm(this.#home, { recursive: true, force: true })
    }
  }
}
