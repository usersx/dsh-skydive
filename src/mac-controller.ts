import { randomUUID } from 'node:crypto'
import type { Action } from './actions.ts'
import { checkMac, type MacAction } from './mac-actions.ts'
import { type Scope } from './desktop.ts'
import type { Ticket } from './runtime.ts'

export type MacResult = { status: 'dispatched' | 'verified'; value: string }
export type Driver = {
  observeMac(intent: MacAction, signal: AbortSignal): Promise<Scope>
  executeMac(intent: MacAction, before: Scope | undefined, signal: AbortSignal): Promise<MacResult>
}

export class MacController {
  readonly #driver: Driver
  #active?: AbortController
  #pending?: { ticket: Ticket; action: MacAction; scope?: Scope; expires: number }
  #writing = false
  constructor(driver: Driver) {
    this.#driver = driver
  }
  stop() {
    this.#pending = undefined
    this.#active?.abort()
    this.#active = undefined
  }
  async propose(infer: (s: AbortSignal) => Promise<Action>): Promise<Ticket> {
    if (this.#writing) throw Error('write_pending')
    this.stop()
    const turn = (this.#active = new AbortController())
    const signal = turn.signal
    try {
      const { kind, ...args } = await infer(signal)
      signal.throwIfAborted()
      if (kind !== 'mac') throw Error('wrong_target')
      const action = checkMac(args)
      const targeted = action.operation === 'click' || action.operation === 'scroll'
      const scope = targeted ? await this.#driver.observeMac(action, signal) : undefined
      signal.throwIfAborted()
      const ticket = Object.freeze({ action, window: scope?.window ?? '', id: randomUUID() })
      this.#pending = { ticket, action, scope, expires: performance.now() + 30_000 }
      return ticket
    } catch (e) {
      if (this.#active === turn) this.stop()
      throw e
    }
  }
  async execute(id: string): Promise<MacResult> {
    const saved = this.#pending,
      turn = this.#active
    if (!saved || !turn || saved.ticket.id !== id || performance.now() >= saved.expires)
      throw Error('mac_changed')
    this.#pending = undefined
    this.#writing = true
    try {
      const result = await this.#driver.executeMac(saved.action, saved.scope, turn.signal)
      turn.signal.throwIfAborted()
      return result
    } finally {
      this.#writing = false
      if (this.#active === turn) this.stop()
    }
  }
}
