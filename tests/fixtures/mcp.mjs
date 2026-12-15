// Minimal stdio peer to exercise DSH's consent contract. Never touches the desktop.
import { createInterface } from 'node:readline'
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const reply = (id, result) => send({ id, result })
let waiting
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize')
    reply(msg.id, {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'test-cua', version: '0' },
    })
  if (msg.method === 'tools/list')
    reply(msg.id, {
      tools: ['cua_get_api_reference', 'cua_reset', 'cua_run_code'].map((name) => ({
        name,
        inputSchema: { type: 'object' },
      })),
    })
  if (msg.method === 'tools/call') {
    if (msg.params.name === 'cua_get_api_reference') {
      reply(msg.id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              keyPassed: Boolean(process.env.DASHSCOPE_API_KEY),
              consent: process.env.DSH_CUA_CONSENT,
              permission: process.env.DSH_PERMISSION_MODE,
              home: process.env.DSH_HOME,
            }),
          },
        ],
      })
    } else {
      waiting = msg.id
      send({
        id: 919,
        method: 'elicitation/create',
        params: {
          message: 'Test application access',
          requestedSchema: {
            type: 'object',
            properties: { decision: { type: 'string', enum: ['Allow once', 'Decline'] } },
            required: ['decision'],
          },
        },
      })
    }
  }
  if (msg.id === 919)
    reply(waiting, {
      content: [
        {
          type: 'text',
          text:
            msg.result?.action === 'accept' && msg.result.content?.decision === 'Allow once'
              ? 'SKYDIVE_PROBE_OK'
              : 'blocked',
        },
      ],
    })
}
