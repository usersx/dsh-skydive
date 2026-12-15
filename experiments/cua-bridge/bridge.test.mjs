import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connectCua } from './bridge.mjs'

// Real DSH facade, synthetic tool binding. No access to a real application.
async function fixture() {
  const sent = []
  let revision = 0
  const binding = async ({method, params}) => {
    switch (method) {
      case 'getCapabilities': return {
        platform: 'darwin', permissions: {accessibility: true, screenRecording: false},
        appLevelAccessibility: true, keyboard: ['window'], sessionLocked: false,
        methods: ['getApp','getState','invoke'], coordinateSpace: 'screenshot-pixels', browser: false,
      }
      case 'getApp': return {appHandle:'demo', name:'Mock', running:true}
      case 'getState': return {...params, snapshotId:'s'+(++revision), windows:[],
        tree:'button [item] '+revision, truncated:false}
      case 'invoke': sent.push(params); return {dispatched:true}
      default: throw Error('Unexpected operation '+method)
    }
  }
  const app = await connectCua(() => binding).getApp('Mock')
  const win = await app.getWindow(17)
  // This epoch is our proposal, separate from the snapshot maintained by DSH.
  // A single session owns all reads and writes. Taking over invalidates queued plans.
  let epoch = 0
  const invalidate = () => { ++epoch }
  async function observe(window = win) {
    const ticket = ++epoch
    const tree = await window.getAccessibilityTree({emit:false})
    if (ticket !== epoch) throw Error('observation superseded')
    return {tree, async dispatch(approved) {
      if (!await approved || ticket !== epoch) return 'blocked'
      ++epoch
      return window.invoke('item')
    }}
  }
  return {sent, win, app, observe, invalidate}
}

test('bridge requires AX state before invoking an element', async () => {
  const {win,sent} = await fixture()
  await assert.rejects(win.invoke('item'), /getAccessibilityTree/)
  assert.equal(sent.length,0)
})
test('bare bridge associates even a reused element ID with the latest snapshot', async () => {
  const {win,sent} = await fixture()
  await win.getAccessibilityTree({emit:false})
  await win.getAccessibilityTree({emit:false})
  await win.invoke('item')
  assert.equal(sent[0].snapshotId,'s2')
})
test('new observation invalidates an older plan even if the element ID is reused', async () => {
  const {observe,sent} = await fixture()
  const old = await observe()
  const fresh = await observe()
  assert.equal(await old.dispatch(true),'blocked')
  assert.equal((await fresh.dispatch(true)).dispatched,true)
  assert.deepEqual(sent,[{appHandle:'demo',windowId:17,snapshotId:'s2',elementId:'item'}])
})
test('switching the selected window invalidates the previous plan', async () => {
  const {app,observe,sent} = await fixture()
  const old = await observe()
  await observe(await app.getWindow(18))
  assert.equal(await old.dispatch(true),'blocked')
  assert.equal(sent.length,0)
})
test('takeover while approval is pending overrides a late approval', async () => {
  const {observe,sent,invalidate} = await fixture()
  const approval = Promise.withResolvers()
  const pending = (await observe()).dispatch(approval.promise)
  invalidate()
  approval.resolve(true)
  assert.equal(await pending,'blocked')
  assert.equal(sent.length,0)
})
test('concurrent duplicate approval only dispatches once', async () => {
  const {observe,sent} = await fixture()
  const plan = await observe()
  await Promise.all([plan.dispatch(true),plan.dispatch(true)])
  assert.equal(sent.length,1)
})
