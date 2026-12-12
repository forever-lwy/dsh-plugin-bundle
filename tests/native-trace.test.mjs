import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { AcpTurn, pumpStep } from '../lib/conversation.js'
import { renderTranscript } from '../lib/history.js'

const call = (turn, fields = {}) => turn.onUpdate({
  sessionUpdate: 'tool_call', toolCallId: 'id-one', name: 'run_command', status: 'pending', ...fields,
})
const update = (turn, fields) => turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'id-one', ...fields })
const reply = (turn, text) => turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const done = (turn, stopReason = 'end_turn') => turn.events.push({ kind: 'done', result: { stopReason } })
const host = { recordUsage() {}, cancel() {}, parkSettleMs: 0, maxContinuations: 0 }
async function step(turn, opts = {}) {
  const assembler = new BlockAssembler()
  for await (const chunk of pumpStep(turn, { ...host, ...opts })) assembler.push(chunk)
  const assistant = assembler.message({ provider: 'antigravity', model: 'test' })
  const text = assistant.content.filter(b => b.type === 'text').map(b => b.text).join('')
  return { assistant, text, finish: assembler.finish.kind }
}

test('native action and approval are replayable assistant text in stream order, never executable DSH calls', async () => {
  const turn = new AcpTurn('tag', true)
  turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'ordinary reasoning' } })
  reply(turn, 'First I will check.')
  const args = { rawInput: { CommandLine: 'npm test' }, locations: [{ path: '/project' }] }
  call(turn, args)
  turn.noteNativeApproval('id-one', 'run_command', 'approved', JSON.stringify(args))
  update(turn, { status: 'in_progress' })
  const result = { status: 'completed', rawOutput: 'Tests passed', content: [{ type: 'content', content: { type: 'text', text: 'Tests passed' } }] }
  update(turn, result)
  update(turn, result)
  reply(turn, 'Done.')
  done(turn)
  const { assistant, finish, text } = await step(turn)
  assert.equal(finish, 'stop')
  assert.equal(assistant.content.some(b => b.type === 'tool-call'), false)
  assert.deepEqual(assistant.content.filter(b => b.type === 'reasoning'), [{ type: 'reasoning', text: 'ordinary reasoning' }])
  assert.match(text, /First I will check\.[\s\S]*run_command \(id-one\)[\s\S]*\/project[\s\S]*approval: approved[\s\S]*in_progress[\s\S]*completed[\s\S]*Done\./)
  const replay = renderTranscript([JSON.parse(JSON.stringify(assistant))])
  assert.equal(replay.match(/npm test/g)?.length, 1)
  assert.equal(replay.match(/Tests passed/g)?.length, 1)
  assert.doesNotMatch(replay, /ordinary reasoning|<tool_call /)
})

test('a post-tool update may arrive first and later ACP details enrich the same record', async () => {
  const turn = new AcpTurn('tag', true)
  update(turn, { name: 'edit_file', status: 'completed', rawOutput: { data: { changed: 'source.ts' } } })
  call(turn, { name: 'edit_file', rawInput: { Path: 'source.ts' } })
  update(turn, {
    status: 'completed',
    content: [
      { type: 'diff', path: 'source.ts', oldText: 'old line', newText: 'new line' },
      { type: 'content', content: { type: 'text', text: 'written' } },
    ],
  })
  done(turn)
  const { text, finish } = await step(turn, { verifyEndTurn: () => assert.fail('would retry an executed edit') })
  assert.equal(finish, 'stop')
  assert.equal(text.match(/status: completed/g)?.length, 1)
  assert.doesNotMatch(text, /pending/)
  assert.match(text, /"changed":"source.ts"/)
  assert.match(text, /"Path":"source.ts"/)
  assert.match(text, /old line/)
  assert.match(text, /new line/)
  assert.match(text, /written/)
})

test('structured or prefixed MCP calls stay out of native traces even when later updates omit or change identity', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { mcpServerName: 'dsh', mcpToolName: 'bash' })
  update(turn, { status: 'completed', rawOutput: 'Already handled by DSH' })
  update(turn, { name: 'run_command', rawOutput: 'reused id' })
  call(turn, { toolCallId: 'id-two', name: 'mcp_dsh_read' })
  update(turn, { toolCallId: 'id-two', rawOutput: 'Hidden MCP output' })
  assert.equal(turn.hasNativeActivity, false)
  const pending = turn.park('bash', { command: 'pwd' })
  const { assistant, text, finish } = await step(turn)
  assert.equal(text, '')
  assert.equal(finish, 'tool-calls')
  assert.deepEqual(assistant.content.map(b => b.id), [pending.id])
  turn.abandon('finished test')
})

test('a real native command mentioning an MCP identifier in its title still records its decision', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { title: 'Find mcp_dsh_read in the documentation' })
  turn.noteNativeApproval('id-one', 'run_command', 'approved')
  update(turn, { status: 'completed', rawOutput: 'Found two references' })
  done(turn)
  const { text } = await step(turn)
  assert.match(text, /approval: approved[\s\S]*Found two references/)
})

test('user cancellation keeps the already streamed action in the DSH interrupted prefix', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { rawInput: { CommandLine: 'pwd' } })
  update(turn, { status: 'completed', rawOutput: '/work' })
  const controller = new AbortController()
  const assembler = new BlockAssembler()
  for await (const chunk of pumpStep(turn, { ...host, holdZeroThoughtText: true }, controller.signal)) {
    assembler.push(chunk)
    if (chunk.type === 'text-delta' && chunk.text.includes('/work')) controller.abort()
  }
  assert.equal(assembler.finish.kind, 'aborted')
  assert.equal(turn.nativeInterrupted, false)
  assert.match(assembler.interruptedBlocks().map(b => b.text).join(''), /pwd[\s\S]*\/work/)
})

test('a zero-answer native denial still gets its routing notice and a visible fallback', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn)
  turn.noteNativeApproval('id-one', 'run_command', 'denied')
  turn.noteNativeDenial({ tool: 'run_command', reason: 'Permission denied by DSH' })
  update(turn, { status: 'failed', error: 'Rejected by reviewer' })
  done(turn)
  let continuations = 0
  const { text, finish } = await step(turn, {
    continueAfterPermissionDenial: async () => {
      continuations++
      return { stopReason: 'end_turn' }
    },
  })
  assert.equal(continuations, 1)
  assert.match(text, /approval: denied/)
  assert.match(text, /Rejected by reviewer/)
  assert.match(text, /Permission denied by DSH/)
  assert.equal(finish, 'stop')
})

test('post-action failures stop visibly and preserve history, ordinary failures and manual switches still propagate', async () => {
  for (const outcome of ['approved', 'denied', 'cancelled']) {
    const turn = new AcpTurn('tag', true)
    turn.noteNativeApproval('id-one', 'write_file', outcome, '{"rawInput":{"Path":"notes.md"}}')
    turn.events.push({ kind: 'error', error: new Error('connection dropped token=hidden') })
    const { text, finish } = await step(turn)
    assert.equal(finish, 'stop')
    assert.equal(turn.nativeInterrupted, true)
    assert.match(text, /notes\.md[\s\S]*未自动重试[\s\S]*connection dropped/)
    assert.doesNotMatch(text, /hidden/)
  }
  for (const manual of [true, false]) {
    const turn = new AcpTurn('tag', true)
    if (manual) {
      turn.noteNativeApproval('id-one', 'run_command', 'approved')
      turn.abandon('switch engine')
    }
    turn.events.push({ kind: 'error', error: new Error('expected failure') })
    await assert.rejects(step(turn), /expected failure/)
  }
})

test('trace redacts credentials and binary attachments, caps oversized fields and limits the whole turn', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { rawInput: { apiKey: 'hidden-key', nested: { password: 'hidden-pass' }, CommandLine: 'cmd --token hidden-token' } })
  update(turn, {
    status: 'completed',
    rawOutput: { data: 'ordinary text', auth: 'hidden-auth', output: 'Authorization: Bearer hidden-value' },
    content: [{ type: 'content', content: { type: 'image', data: 'hidden-image' } }],
  })
  for (let i = 0; i < 30; i++) {
    update(turn, { rawOutput: 'begin-' + i + ' ' + 'long output '.repeat(1000) + ' last line' })
  }
  done(turn)
  const { text } = await step(turn)
  assert.doesNotMatch(text, /hidden-/)
  assert.match(text, /ordinary text/)
  assert.match(text, /\[redacted\]/)
  assert.match(text, /\[binary omitted\]/)
  assert.match(text, /begin-0[\s\S]*\[truncated\][\s\S]*last line/)
  assert.match(text, /omitted to limit conversation size/)
  assert.ok(text.length <= 48_000)
})

test('ACP plan changes reach the next provider without repeating identical snapshots', async () => {
  const turn = new AcpTurn('tag', true)
  const plan = status => turn.onUpdate({ sessionUpdate: 'plan', entries: [{ content: 'Inspect examples', status, priority: 'high' }] })
  plan('in_progress')
  plan('in_progress')
  plan('completed')
  assert.equal(turn.hasNativeActivity, false)
  reply(turn, 'Ready.')
  done(turn)
  const { assistant } = await step(turn)
  const transcript = renderTranscript([assistant])
  assert.equal(transcript.match(/Inspect examples/g)?.length, 2)
  assert.match(transcript, /in_progress[\s\S]*completed[\s\S]*Ready\./)
})
