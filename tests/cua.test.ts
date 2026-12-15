import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { CuaConnection, launchConfig } from '../src/cua.ts'

const launch = { command: process.execPath, args: [resolve('tests/fixtures/mcp.mjs')] }
test('MCP subprocess receives no API key and defaults to declining prompts', async () => {
  const old = process.env.DASHSCOPE_API_KEY
  process.env.DASHSCOPE_API_KEY = 'test-only'
  let home: string | undefined
  try {
    const cua = await CuaConnection.open({ launch })
    try {
      const result = JSON.parse(await cua.reference())
      home = result.home
      assert.equal(result.keyPassed, false)
      assert.equal(result.consent, 'elicit')
      assert.equal(result.permission, 'workspace-write')
      assert.ok(home && existsSync(home))
      await assert.rejects(cua.probe(), /cua_probe_failed/)
    } finally {
      await cua.close()
    }
    assert.ok(home && !existsSync(home))
    await assert.rejects(cua.reference(), /closed/)
  } finally {
    if (old === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = old
  }
})

test('only a label offered by the server can be forwarded', async () => {
  let choice = 'not listed'
  let called = 0
  const cua = await CuaConnection.open({
    launch,
    consent: async (message, labels) => {
      called++
      assert.equal(message, 'Test application access')
      assert.deepEqual(labels, ['Allow once', 'Decline'])
      return choice
    },
  })
  try {
    await assert.rejects(cua.probe(), /cua_probe_failed/)
    choice = 'Allow once'
    await cua.probe()
    assert.equal(called, 2)
  } finally {
    await cua.close()
  }
})
test('disallow PATH fallback for a configured DSH binary', () => {
  assert.throws(() => launchConfig('dsh'), /absolute/)
})
