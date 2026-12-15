import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  automatic,
  catalog,
  checkStep,
  launchPrefix,
  uniqueApps,
  type LiveDriver,
  type Step,
} from '../src/live-actions.ts'
import { LiveSession } from '../src/live.ts'
import type { Decision, Events, LiveModel } from '../src/live-model.ts'
import { desktopOperation, type DesktopApi } from '../src/desktop.ts'

const calc = { operation: 'calculate', app: '计算器', target: '', value: '123*789' } as const
const draft = { operation: 'draft', app: '文本编辑', target: '', value: '97047' } as const
const done = { operation: 'finish', app: '', target: '', value: '已完成' } as const
const apps = catalog.slice(0, 2)

async function rig(t: TestContext, steps: Step[], auto = true, reviewSpeech = false) {
  const writes: string[] = [],
    feedback: string[] = [],
    notices: { event: string; id?: string; code?: string; key?: string }[] = []
  let events!: Events
  let finished = false
  let decisions = 0
  const model: LiveModel = {
    ready: Promise.resolve(),
    audio() {},
    frame() {
      return true
    },
    async decide() {
      const step = steps[decisions++]
      if (!step) throw Error()
      return { callId: String(decisions), step }
    },
    feedback(_, status) {
      feedback.push(status)
    },
    close() {
      finished = true
    },
  }
  const driver: LiveDriver = {
    async running() {
      return apps
    },
    async prepare() {
      return undefined
    },
    async run(c) {
      writes.push(c.step.operation)
      return { status: 'verified', value: c.step.operation === 'calculate' ? '97047' : 'ok' }
    },
  }
  const session = new LiveSession({
    apps,
    auto,
    reviewSpeech,
    driver,
    model: (e) => {
      events = e
      return model
    },
    emit: (event, fields) => {
      notices.push({ event, ...fields })
    },
  })
  t.after(() => session.stop())
  await model.ready
  const frame = () => session.frame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const until = async (event: string) => {
    for (let i = 0; i < 125; i++) {
      const msg = notices.find((x) => x.event === event)
      if (msg) return msg
      await sleep(12)
    }
    throw Error('missing ' + event + ' events ' + JSON.stringify(notices))
  }
  return {
    session,
    model,
    driver,
    events,
    notices,
    writes,
    feedback,
    frame,
    until,
    closed: () => finished,
    calls: () => decisions,
  }
}

test('partial speech launches only the named app before completion; writes require confirmation and a new observation', async (t) => {
  const h = await rig(t, [calc, draft, done])
  h.frame()
  h.events.speech('a')
  h.events.transcript('打开计算器', false, 'a')
  h.events.transcript('打开计算器。', false, 'a')
  await h.until('effect')
  assert.deepEqual(h.writes, ['open'])
  assert.equal(h.calls(), 0)
  h.events.transcript('打开计算器。', true, 'a')
  h.events.speech('b')
  h.events.transcript('计算 123 乘以 789 并写入文本编辑', true, 'b')
  await sleep(780)
  assert.equal(h.calls(), 0)
  h.frame()
  await h.until('doing')
  await sleep(100)
  assert.deepEqual(h.writes, ['open', 'calculate'])
  assert.equal(h.calls(), 1)
  h.frame()
  const confirm = await h.until('approval')
  assert.deepEqual(h.writes, ['open', 'calculate'])
  h.session.approve('other', true)
  await sleep(5)
  assert.equal(h.writes.length, 2)
  h.session.approve(confirm.id!, true)
  h.session.approve(confirm.id!, true)
  await sleep(20)
  h.frame()
  await h.until('answer')
  assert.deepEqual(h.writes, ['open', 'calculate', 'draft'])
  assert(h.session.active)
  h.events.transcript('停止共享。', true, 'c')
  assert(h.closed())
})

test('stop and edit invalidate stale recognition, pending permissions and old frames', async (t) => {
  const h = await rig(t, [draft, done])
  h.events.speech('a')
  h.events.transcript('打开计算器', false, 'a')
  h.session.interrupt()
  h.events.transcript('打开计算器。', true, 'a')
  h.frame()
  h.session.typed('写入数字')
  h.frame()
  const grant = await h.until('approval')
  h.events.speech('b')
  h.session.approve(grant.id!, true)
  h.events.transcript('打开计算器。', true, 'a')
  h.events.transcript('等一下', true, 'b')
  await sleep(20)
  assert.deepEqual(h.writes, [])
  assert(h.session.active)
  h.session.stop()
  assert(h.closed())
})

test('late model response after new speech cannot reach the executor', async (t) => {
  const h = await rig(t, [])
  const pending = Promise.withResolvers<Decision>()
  h.model.decide = () => pending.promise
  h.session.typed('计算 123 乘以 789')
  h.frame()
  await h.until('thinking')
  h.events.speech('new')
  pending.resolve({ callId: 'old', step: calc })
  await sleep(40)
  assert.deepEqual(h.writes, [])
  assert.deepEqual(h.feedback, ['interrupted'])
})

test('auto off and untrusted screen requests cannot auto-dispatch', async (t) => {
  const h = await rig(t, [calc], false)
  h.events.speech('a')
  h.events.transcript('打开计算器', false, 'a')
  h.events.transcript('打开计算器。', false, 'a')
  h.session.typed('这是什么界面')
  h.frame()
  const prompt = await h.until('approval')
  h.session.approve(prompt.id!, false)
  assert.equal((await h.until('ended')).code, 'live_declined')
  assert.deepEqual(h.writes, [])
})

test('actions are one at a time, interrupt cancels in-flight native operation', async (t) => {
  const h = await rig(t, [calc, done])
  let cancelled = false
  h.driver.run = async (_a, _s, signal) => {
    signal.addEventListener('abort', () => {
      cancelled = true
    })
    await sleep(2000, undefined, { signal })
    return { status: 'verified', value: '123' }
  }
  h.session.typed('计算123 × 789')
  h.frame()
  await h.until('doing')
  h.session.interrupt()
  assert(cancelled)
  await sleep(20)
  assert.equal(h.notices.filter((e) => e.event === 'effect').length, 0)
})

test('duplicate effects are stopped without replay', async (t) => {
  const h = await rig(t, [calc, calc])
  h.session.typed('计算123*789')
  h.frame()
  await h.until('effect')
  h.frame()
  assert.equal((await h.until('ended')).code, 'live_repeat')
  assert.deepEqual(h.writes, ['calculate'])
})

test('no action outside chosen apps or through a sensitive control', () => {
  assert.throws(() => checkStep(calc, [apps[1]!]))
  assert.throws(() => checkStep({ ...calc, operation: 'click', target: '发送', value: '' }, apps))
  assert.throws(() => checkStep({ ...calc, operation: 'fill', target: '密码' }, apps))
  assert.throws(() => checkStep({ ...calc, code: 'untrusted' }, apps))
  assert(!automatic(calc, '不要帮我计算'))
  assert(!automatic({ ...calc, operation: 'open' }, '打开日历后再看看计算器'))
  assert(!automatic(draft, '写入文本编辑'))
  assert(!launchPrefix('不要打开计算器', apps))
  assert(!launchPrefix('打开文本编辑器', apps))
  const dynamic = uniqueApps([
    { id: 'com.example.todo', name: 'Tasks' },
    { id: 'com.apple.Terminal', name: '终端' },
    { name: '计算器', id: 'org.example.wrong' },
  ])
  assert(!dynamic.some((a) => a.name === '终端'))
  assert.equal(dynamic.find((a) => a.name === '计算器')?.id, 'com.apple.calculator')
  assert.equal(
    checkStep({ operation: 'fill', app: 'Tasks', target: '备注', value: '周四' }, dynamic).app.id,
    'com.example.todo',
  )
})

test('fill named empty fields only, refuse changed windows, do not send Enter', async () => {
  let state = ' - [4] AXTextField valueWritable=true value="" placeholder="标题"'
  let writes = 0
  const window = {
    getAccessibilityTree: async () => state,
    setValue: async (id: string, value: string) => {
      assert.equal(id, '4')
      writes++
      state = ' - [4] AXTextField valueWritable=true = "' + value + '" placeholder="标题"'
      return { dispatched: true }
    },
  }
  const api = {
    getCapabilities: async () => ({ permissions: { accessibility: true }, sessionLocked: false }),
    listApps: async () => [{ id: 'com.example.todo', pid: 1 }],
    getApp: async () => ({
      getWindows: async () => [
        { windowId: 'a', onCurrentSpace: true, isOnScreen: true, bounds: { width: 300, height: 400 } },
      ],
      getWindow: async () => window,
    }),
  } as unknown as DesktopApi
  const cmd = {
    operation: 'fill',
    appId: 'com.example.todo',
    argument: '标题',
    content: '跟进',
  } as const
  const scope = await desktopOperation(api, cmd)
  assert('revision' in scope)
  const out = await desktopOperation(api, { ...cmd, before: scope })
  assert('status' in out && out.status === 'verified')
  await assert.rejects(desktopOperation(api, { ...cmd, before: scope }))
  assert.equal(writes, 1)
})

test('reviewed speech accepts only final in-session recognition, ignores background and rejects replay', async (t) => {
  const h = await rig(t, [calc, done], true, true)
  h.frame()
  h.events.speech('other')
  h.events.transcript('打开文本编辑', true, 'other')
  h.events.speech('mine')
  h.events.transcript('计算123乘789', false, 'mine')
  h.events.transcript('计算123乘789', true, 'mine')
  const keys = h.notices.filter((n) => n.event === 'caption').map((n) => n.key!)
  assert.equal(keys.length, 2)
  h.session.submitSpeech(['made-up'])
  h.session.typed('123*789')
  await sleep(800)
  assert.equal(h.calls(), 0)
  h.session.submitSpeech([keys[1]!])
  h.frame()
  h.events.speech('late')
  h.events.transcript('其他声音', true, 'late')
  await h.until('effect')
  h.frame()
  await h.until('answer')
  h.session.submitSpeech(keys)
  h.frame()
  assert.deepEqual(h.writes, ['calculate'])
  assert.equal(h.calls(), 2)
})
