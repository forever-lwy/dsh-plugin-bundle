import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AcpProcess } from '../lib/acp-process.js'
import { approveNativeTool } from '../lib/index.js'
import { nativeApprovals } from '../lib/native-approval.js'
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
    reportedToolCalls: new Map(), advertisedToolNames: new Set(['search']), activeToolNames: new Set(['search']),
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

const lazyInput = { ServerName: 'dsh', ToolName: 'search', Arguments: rawInput }
const lazyCall = { toolCallId: call.toolCallId, name: 'call_mcp_tool', kind: 'execute', rawInput: lazyInput }

for (const engineMode of ['native', 'bridge']) {
  test(`${engineMode} grants one lazy DSH MCP transport request without native approval`, async () => {
    const { state, port, update, decide, approvals } = setup(lazyCall)
    state.engineMode = engineMode
    port.hasHandshake = key => key === 'tenant'
    const req = { ...request, toolCall: structuredClone(lazyCall) }
    update({ status: 'pending' })
    assert.deepEqual(await decide(req), allowed)
    update({ status: 'in_progress' })
    assert.deepEqual(await decide(req), denied, 'a status update cannot renew the grant')
    assert.deepEqual(approvals, [])
  })

  test(`${engineMode} rejects unverified lazy MCP targets, stale calls and blanket grants`, async () => {
    for (const [label, overrides] of [
      ['unreported', { report: null }],
      ['no handshake', { handshake: false }],
      ['wrong session', { sessionId: 'other' }],
      ['inactive turn', { turnLive: false }],
      ['finished', { update: { status: 'completed' } }],
      ['foreign server', { input: { ...lazyInput, ServerName: 'other' } }],
      ['malformed arguments', { input: { ...lazyInput, Arguments: [] } }],
      ['missing reported input', { report: { ...lazyCall, rawInput: undefined } }],
      ['disabled after load', { disabled: true }],
      ['unadvertised tool', { input: { ...lazyInput, ToolName: 'write' } }],
      ['changed arguments', { claim: { rawInput: { ...lazyInput, Arguments: { query: 'different' } } } }],
      ['spoofed title', { report: { ...lazyCall, name: undefined, title: 'call_mcp_tool' } }],
      ['conflicting update', { update: { name: 'run_command' } }],
      ['conflicting metadata', { claim: { _meta: { mcpToolName: 'write' } } }],
      ['always only', { choices: [options[0]], expected: { outcome: 'cancelled' } }],
    ]) {
      const toolCall = { ...lazyCall, rawInput: overrides.input ?? lazyInput }
      const { report = toolCall, sessionId = 'acp', choices = options, expected = denied } = overrides
      const { state, port, update, decide, approvals } = setup(report)
      state.engineMode = engineMode
      state.turnLive = overrides.turnLive ?? true
      if (overrides.disabled) state.activeToolNames.clear()
      port.hasHandshake = () => overrides.handshake ?? true
      if (overrides.update) update(overrides.update)
      assert.deepEqual(await decide({ sessionId, toolCall: { ...toolCall, ...overrides.claim }, options: choices }), expected, label)
      assert.deepEqual(approvals, [], label)
    }
  })
}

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

test('workspace auto-approval uses the live session policy and ACP cwd and respects never', async t => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'agy-live-policy-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'workspace')
  mkdirSync(root)
  const agent = { session: { header: { cwd: parent } } }
  const policy = { mode: 'workspace-write', workspaceRoot: root }
  const requests = []
  const services = {
    agents: { get: () => agent },
    sandboxPolicy: { resolve({ session }) { assert.equal(session, agent.session); return policy } },
    approval: { async request(req) { requests.push(req); return 'rejected' } },
  }
  const ctx = { get: key => services[key] }
  const signal = new AbortController().signal
  const write = cwd => approveNativeTool(ctx, 's', 'write_file', JSON.stringify({ rawInput: { Path: 'notes.md' } }), signal, cwd)
  assert.equal(await write(root), true)
  assert.equal(requests.length, 0)
  assert.equal(await write(parent), false)
  assert.ok(requests[0].reason.includes(root))
  assert.ok(requests[0].reason.includes('notes.md'))
  assert.equal(await approveNativeTool(ctx, 's', 'run_command', '{"rawInput":{"CommandLine":"pwd"}}', signal, root), false)
  assert.equal(requests[1].toolName, 'run_command')
  policy.mode = 'read-only'
  assert.equal(await write(root), false)
  policy.mode = 'workspace-write'
  services.approval.overrideOf = () => 'never'
  assert.equal(await write(root), false)
  assert.equal(requests.length, 4)
  delete services.approval
  assert.equal(await write(root), false)
})

test('Native review metadata belongs to one live question and only the display copy carries the handoff', async () => {
  const agent = { session: {} }
  const signal = new AbortController().signal
  const tasks = []
  const services = {
    agents: { get: () => agent },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/workspace' }) },
    approval: { request(request) {
      const waiter = Promise.withResolvers()
      tasks.push({ ...waiter, request })
      return waiter.promise
    } },
  }
  const ctx = { get: key => services[key] }
  const details = JSON.stringify({ rawInput: { CommandLine: 'ls', toolSummary: 'untrusted title' } })
  const ask = () => approveNativeTool(ctx, 'one', 'run_command', details, signal, '/workspace/src')
  const first = ask()
  const second = ask()
  const [a, b] = tasks
  const req = a.request
  const metadata = nativeApprovals.get(req)
  assert.ok(Object.isFrozen(metadata))
  assert.equal(metadata.toolName, 'run_command')
  assert.equal(metadata.cwd, '/workspace/src')
  assert.equal(metadata.workspaceRoot, '/workspace')
  assert.equal(metadata.details, details)
  assert.equal(nativeApprovals.get({ ...req }), undefined)
  assert.deepEqual(Reflect.ownKeys(req).sort(), ['agent', 'displayReason', 'reason', 'signal', 'toolName'])
  const audit = req.reason
  assert.ok(audit.endsWith(details))
  assert.match(audit, /例行单次审批.*无需先在沙箱内尝试/)
  assert.match(audit, /DSH 工具沙箱不约束/)
  metadata.showReview({ zh: '模型拒绝', en: 'Review denied' })
  assert.equal(req.reason, audit)
  assert.ok(req.displayReason.zh.startsWith('模型拒绝') && req.displayReason.zh.endsWith(details))
  assert.ok(req.displayReason.en.startsWith('Review denied') && req.displayReason.en.endsWith(details))
  assert.equal(b.request.displayReason.zh, audit)
  a.resolve('allowed-once')
  assert.equal(await first, true)
  assert.equal(nativeApprovals.get(req), undefined)
  assert.ok(nativeApprovals.get(b.request))
  b.reject(Error('review cancelled'))
  assert.equal(await second, false)
  assert.equal(nativeApprovals.get(b.request), undefined)
})

test('denial hints stay local to the rejected request and never grant execution', async () => {
  const agent = { session: {} }
  const queue = []
  const services = {
    agents: { get: () => agent },
    approval: { request(request) {
      const waiter = Promise.withResolvers()
      queue.push({ ...waiter, metadata: nativeApprovals.get(request) })
      return waiter.promise
    } },
  }
  const ctx = { get: key => services[key] }
  const ask = () => {
    const notes = []
    const controller = new AbortController()
    const result = approveNativeTool(ctx, 'one', 'run_command', JSON.stringify({ rawInput }), controller.signal, '/work', kind => notes.push(kind))
    return { ...queue.shift(), notes, controller, result }
  }
  const a = ask(), b = ask()
  a.metadata.reportDenial('rework')
  b.metadata.reportDenial('block')
  b.metadata.reportDenial('rework')
  assert.deepEqual(a.notes, [])
  b.resolve('rejected')
  a.resolve('rejected')
  assert.deepEqual(await Promise.all([a.result, b.result]), [false, false])
  a.metadata.reportDenial('block')
  assert.deepEqual(a.notes, ['rework'])
  assert.deepEqual(b.notes, ['block'])
  for (const outcome of ['allowed-once', 'cancelled', 'unavailable', 'rejected']) {
    const pending = ask()
    pending.metadata.reportDenial(outcome === 'rejected' ? 'untrusted text' : 'rework')
    pending.resolve(outcome)
    assert.equal(await pending.result, outcome === 'allowed-once')
    assert.deepEqual(pending.notes, [])
  }
  const cancelled = ask()
  cancelled.metadata.reportDenial('rework')
  cancelled.controller.abort()
  cancelled.resolve('rejected')
  assert.equal(await cancelled.result, false)
  assert.deepEqual(cancelled.notes, [])
  const stale = ask()
  stale.metadata.reportDenial('rework')
  services.agents.get = () => undefined
  stale.resolve('rejected')
  assert.equal(await stale.result, false)
  assert.deepEqual(stale.notes, [])
})
