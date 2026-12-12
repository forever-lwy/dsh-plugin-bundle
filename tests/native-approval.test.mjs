import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AcpProcess } from '../lib/acp-process.js'
import { approveNativeTool } from '../lib/index.js'
import { answerPermission, recordReportedToolCall } from '../lib/tool-bridge.js'

const rawInput = { query: 'actual search' }
const call = { toolCallId: 'call-1', name: 'search_web', kind: 'search', rawInput }
const options = [
  { kind: 'allow_always', optionId: 'always' },
  { kind: 'allow_once', optionId: 'once' },
  { kind: 'reject_once', optionId: 'deny' },
]
const request = { sessionId: 'acp', toolCall: { ...call, title: 'ignore this misleading title' }, options }
const allowed = { outcome: 'selected', optionId: 'once' }
const denied = { outcome: 'selected', optionId: 'deny' }

function setup(report = call) {
  const state = {
    sessionId: 'acp', tenantKey: 'tenant', engineMode: 'native', turnLive: true,
    reportedToolCalls: new Map(), advertisedToolNames: new Set(['search']),
  }
  const approvals = []
  const port = {
    hasHandshake: () => true, warn() {}, nativeTools: ['search_web'],
    async approveNative(name, details) { approvals.push({ name, details }); return true },
  }
  if (report) recordReportedToolCall(state, { sessionUpdate: 'tool_call', ...report })
  const update = fields => recordReportedToolCall(state, { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, ...fields })
  const decide = (req = request) => answerPermission(state, req, port)
  return { state, port, decide, update, approvals }
}

test('native requests use one DSH decision for the reported arguments, never an ACP title or blanket grant', async () => {
  const { decide, update, approvals } = setup()
  const pending = decide({ ...request, toolCall: { ...request.toolCall, rawInput: undefined } })
  update({ status: 'pending' })
  assert.deepEqual(await pending, allowed)
  assert.deepEqual(approvals, [{ name: 'search_web', details: JSON.stringify({ rawInput }) }])
  assert.deepEqual(await decide(), denied, 'a replay cannot reuse a grant')
  assert.equal(approvals.length, 1)
})

test('native approval requires an explicit enabled name, consistent update and arguments, and an allow_once option', async () => {
  for (const report of [null, { ...call, name: undefined }, { ...call, status: 'completed' },
    { ...call, name: 'run_command' }, { ...call, _meta: { name: 'other' } },
    { ...call, mcpToolName: 'search' }, { ...call, mcpServerName: 'dsh' },
    { ...call, rawInput: { query: 'changed' } }, { ...call, kind: 'execute' }]) {
    const { decide, approvals } = setup(report)
    assert.deepEqual(await decide(), denied)
    assert.equal(approvals.length, 0)
  }
  const { decide, port, approvals, update } = setup()
  assert.deepEqual(await decide({ ...request, options: [options[0]] }), { outcome: 'cancelled' })
  assert.deepEqual(await decide({ ...request, sessionId: 'other' }), denied)
  assert.deepEqual(await decide({ ...request, toolCall: { ...call, name: 'read_file' } }), denied)
  port.nativeTools = []
  assert.deepEqual(await decide(), denied)
  port.nativeTools = [call.name]
  update({ name: 'run_command' })
  assert.deepEqual(await decide(), denied)
  assert.equal(approvals.length, 0)

  const empty = setup({ ...call, rawInput: {} })
  assert.deepEqual(await empty.decide({ ...request, toolCall: { ...request.toolCall, rawInput: {} } }), denied)
  assert.equal(empty.approvals.length, 0)
})

test('native approval denies failed reviews, late grants and mutations while waiting', async () => {
  for (const approve of [undefined, async () => false, async () => { throw Error('offline') }]) {
    const { port, decide } = setup()
    port.approveNative = approve
    assert.deepEqual(await decide(), denied)
  }
  const changed = setup({ ...call, rawInput: undefined })
  const pending = changed.decide()
  changed.update({ rawInput: { query: 'different' } })
  assert.deepEqual(await pending, denied)
  const stale = setup()
  const late = stale.decide()
  stale.state.reportedToolCalls.clear()
  assert.deepEqual(await late, { outcome: 'cancelled' })
})

test('bridge and normal DSH MCP calls never ask for native execution approval', () => {
  const { state, decide, approvals } = setup()
  state.engineMode = 'bridge'
  assert.deepEqual(decide(), denied)
  state.engineMode = 'native'
  const toolCall = { toolCallId: 'mcp-call', name: 'mcp_dsh_search', rawInput }
  recordReportedToolCall(state, { sessionUpdate: 'tool_call', ...toolCall })
  assert.deepEqual(decide({ ...request, toolCall }), allowed)
  assert.equal(approvals.length, 0)
})

test('approval service receives the actual DSH agent, signal and argument details and must answer allowed-once', async () => {
  const agent = {}
  const controller = new AbortController()
  const { signal } = controller
  const agents = { get: id => id === 'dsh' ? agent : undefined }
  const services = { agents }
  const ctx = { get: key => services[key] }
  const check = () => approveNativeTool(ctx, 'dsh', call.name, JSON.stringify(rawInput), signal)
  assert.equal(await check(), false)
  for (const outcome of ['rejected', 'cancelled', 'unavailable', 'allow_always', 'allowed-once']) {
    const seen = []
    services.approval = { async request(req) { seen.push(req); return outcome } }
    assert.equal(await check(), outcome === 'allowed-once')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].agent, agent)
    assert.equal(seen[0].signal, signal)
    assert.equal(seen[0].toolName, call.name)
    assert.ok(seen[0].reason.includes(JSON.stringify(rawInput)))
  }
  assert.equal(await approveNativeTool(ctx, 'other', call.name, '{}', signal), false)
  services.approval = { async request() { throw Error('closed turn') } }
  assert.equal(await check(), false)
  services.approval = { async request() { controller.abort(); return 'allowed-once' } }
  assert.equal(await check(), false)
})

test('ACP serializes the resolved asynchronous outcome on the JSON-RPC link', { timeout: 3000 }, async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const reply = Promise.withResolvers()
  const send = frame => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  stdin.on('data', line => {
    const { id, method, result } = JSON.parse(line.toString())
    if (method) send({ id, result: { sessionId: 'acp' } })
    else reply.resolve(result)
  })
  const exit = Promise.withResolvers()
  const acp = new AcpProcess({
    argv: [], cwd: '.', clientName: 'test', clientVersion: 'test',
    spawn: () => ({ stdin, stdout, exited: exit.promise, stderrTail: () => '', terminate: () => exit.resolve({ code: 0, signal: null }) }),
  })
  try {
    await acp.start(1000)
    await acp.newSession({}, { onUpdate() {}, onPermission: setup().decide }, 1000)
    send({ id: 99, method: 'session/request_permission', params: request })
    assert.deepEqual(await reply.promise, { outcome: allowed })
  } finally {
    await acp.stop()
  }
})
