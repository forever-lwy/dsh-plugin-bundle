import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BlockAssembler, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { AcpTurn, pumpStep } from '../lib/conversation.js'
import { renderTranscript } from '../lib/history.js'
import { nativeTraceMessage } from '../lib/native-trace.js'
import { nativeSessionRecorder } from '../lib/index.js'
import { planPrompt } from '../lib/acp-session.js'

const call = (turn, fields = {}) => turn.onUpdate({
  sessionUpdate: 'tool_call', toolCallId: 'id-one', name: 'run_command', status: 'pending', ...fields,
})
const update = (turn, fields) => turn.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'id-one', ...fields })
const think = (turn, text) => turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
const reply = (turn, text) => turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const done = (turn, stopReason = 'end_turn') => turn.events.push({ kind: 'done', result: { stopReason } })
const host = { recordUsage() {}, cancel() {}, parkSettleMs: 0, maxContinuations: 0 }
async function step(turn, opts = {}) {
  const assembler = new BlockAssembler()
  const notices = []
  const recordNativeTrace = record => { notices.push(nativeTraceMessage(record)); return true }
  for await (const chunk of pumpStep(turn, { ...host, recordNativeTrace, ...opts })) assembler.push(chunk)
  const assistant = assembler.message({ provider: 'antigravity', model: 'test' })
  const text = assistant.content.filter(b => b.type === 'text').map(b => b.text).join('')
  const trace = notices.map(notice => notice.content[0].text).join('\n')
  assert.doesNotMatch(text, /rawInput:|rawOutput:|approval:|Antigravity tool history/)
  return { assistant, text, trace, notices, finish: assembler.finish.kind }
}

test('native action and approval share one replayable notice outside the answer and reasoning', async () => {
  const turn = new AcpTurn('tag', true)
  think(turn, 'ordinary reasoning')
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
  const { assistant, finish, text, trace, notices } = await step(turn)
  assert.equal(finish, 'stop')
  assert.equal(assistant.content.some(b => b.type === 'tool-call'), false)
  assert.deepEqual(assistant.content.filter(b => b.type === 'reasoning'), [{ type: 'reasoning', text: 'ordinary reasoning' }])
  assert.equal(text, 'First I will check.Done.')
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0].source, {
    kind: 'agy-native-tool', form: 'notice', summary: 'run_command · completed',
    review: { v: 1, tool: 'run_command', status: 'completed', approval: 'approved', paths: ['/project'] },
    position: { block: 1, offset: 'First I will check.'.length, order: 0 },
  })
  assert.match(trace, /run_command \(id-one\)[\s\S]*\/project[\s\S]*approval: approved[\s\S]*in_progress[\s\S]*completed/)
  const replay = renderTranscript(JSON.parse(JSON.stringify([...notices, assistant])))
  assert.match(replay, /<tool_result source="antigravity">/)
  assert.doesNotMatch(replay, /<user>/)
  assert.equal(replay.match(/npm test/g)?.length, 1)
  assert.equal(replay.match(/Tests passed/g)?.length, 1)
  assert.doesNotMatch(replay, /ordinary reasoning|<tool_call /)
})

test('position follows the first event inside reasoning without splitting or rewriting assistant blocks', async () => {
  const turn = new AcpTurn('tag', true)
  const prefix = '先核对🔎'
  think(turn, prefix)
  call(turn)
  turn.noteNativeApproval('id-one', 'run_command', 'approved')
  think(turn, '继续分析')
  update(turn, { status: 'completed', rawOutput: 'done' })
  reply(turn, 'Answer.')
  done(turn)
  const { assistant, notices } = await step(turn)
  assert.deepEqual(assistant.content, [
    { type: 'reasoning', text: prefix + '继续分析' },
    { type: 'text', text: 'Answer.' },
  ])
  assert.equal(notices.length, 1)
  const [notice] = JSON.parse(JSON.stringify(notices))
  const { position, ...legacy } = notice.source
  assert.deepEqual(position, { block: 0, offset: prefix.length, order: 0 })
  assert.equal(assistant.content[position.block].text.slice(0, position.offset), prefix)
  assert.equal(renderTranscript([notice, assistant]), renderTranscript([{ ...notice, source: legacy }, assistant]))
})

test('parallel records retain their start order when the second notice is published first', async () => {
  const turn = new AcpTurn('tag', true)
  think(turn, 'A')
  call(turn)
  call(turn, { toolCallId: 'two' })
  update(turn, { toolCallId: 'two', status: 'completed' })
  think(turn, 'B')
  update(turn, { status: 'completed' })
  done(turn)
  const { notices } = await step(turn)
  assert.match(notices[0].content[0].text, /\(two\)/)
  assert.match(notices[1].content[0].text, /\(id-one\)/)
  assert.deepEqual(notices.map(n => n.source.position), [
    { block: 0, offset: 1, order: 1 },
    { block: 0, offset: 1, order: 0 },
  ])
})

test('a held prefix counts towards the position without forcing its publication', async () => {
  const turn = new AcpTurn('tag', true)
  reply(turn, 'Intro.')
  call(turn)
  update(turn, { status: 'completed' })
  reply(turn, 'End.')
  done(turn)
  const events = []
  for await (const chunk of pumpStep(turn, {
    ...host, holdZeroThoughtText: true,
    recordNativeTrace(record) { events.push(record.position); return true },
  })) {
    if (chunk.type === 'text-delta') events.push(chunk.text)
  }
  assert.deepEqual(events, [{ block: 0, offset: 6, order: 0 }, 'Intro.End.'])
})

test('positions reset across DSH steps of one ACP turn, even for a late update after a parked tool', async () => {
  const turn = new AcpTurn('tag', true)
  think(turn, 'Plan')
  reply(turn, 'Start')
  call(turn)
  const parked = turn.park('search', { query: 'docs' })
  const first = await step(turn)
  assert.equal(first.finish, 'tool-calls')
  assert.deepEqual(first.notices[0].source.position, { block: 1, offset: 5, order: 0 })
  parked.result.resolve({ content: [] })
  update(turn, { status: 'completed', rawOutput: 'late result' })
  reply(turn, 'Done.')
  done(turn)
  const second = await step(turn)
  assert.deepEqual(second.notices[0].source.position, { block: 0, offset: 0, order: 0 })
  assert.match(second.trace, /late result/)
  assert.equal(second.text, 'Done.')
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
  const { trace: text, finish, notices } = await step(turn, { verifyEndTurn: () => assert.fail('would retry an executed edit') })
  assert.equal(finish, 'stop')
  assert.equal(notices.length, 1)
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
  const { trace: text } = await step(turn)
  assert.match(text, /approval: approved[\s\S]*Found two references/)
})

test('user cancellation keeps the already streamed action in the DSH interrupted prefix', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { rawInput: { CommandLine: 'pwd' } })
  update(turn, { status: 'completed', rawOutput: '/work' })
  const controller = new AbortController()
  reply(turn, 'Started')
  const assembler = new BlockAssembler()
  for await (const chunk of pumpStep(turn, { ...host, holdZeroThoughtText: true }, controller.signal)) {
    assembler.push(chunk)
    if (chunk.type === 'reasoning-delta' && chunk.text.includes('/work')) controller.abort()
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
  const { text, trace, finish } = await step(turn, {
    continueAfterPermissionDenial: async () => {
      continuations++
      return { stopReason: 'end_turn' }
    },
  })
  assert.equal(continuations, 1)
  assert.match(trace, /approval: denied/)
  assert.match(trace, /Rejected by reviewer/)
  assert.match(text, /Permission denied by DSH/)
  assert.equal(finish, 'stop')
})

test('post-action failures stop visibly and preserve history, ordinary failures and manual switches still propagate', async () => {
  for (const outcome of ['approved', 'denied', 'cancelled']) {
    const turn = new AcpTurn('tag', true)
    turn.noteNativeApproval('id-one', 'write_file', outcome, '{"rawInput":{"Path":"notes.md"}}')
    turn.events.push({ kind: 'error', error: new Error('connection dropped token=hidden') })
    const { text, trace, finish } = await step(turn)
    assert.equal(finish, 'stop')
    assert.equal(turn.nativeInterrupted, true)
    assert.match(trace, /notes\.md/)
    assert.match(text, /未自动重试[\s\S]*connection dropped/)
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
  const { trace: text } = await step(turn)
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
  const { assistant, notices } = await step(turn)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].source.review, undefined)
  assert.deepEqual(notices[0].source.position, { block: 0, offset: 0, order: 0 })
  const transcript = renderTranscript([...notices, assistant])
  assert.equal(transcript.match(/Inspect examples/g)?.length, 2)
  assert.match(transcript, /in_progress[\s\S]*completed[\s\S]*Ready\./)
})

test('long PPT turn keeps compact copy2 failure and denied cleanup after a parked DSH step', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn)
  for (let i = 0; i < 15; i++) update(turn, { rawOutput: i + ' large result '.repeat(800) })
  update(turn, { status: 'completed' })
  const parked = turn.park('search', { query: 'docs' })
  const first = await step(turn)
  assert.match(first.trace, /omitted to limit conversation size/)
  parked.result.resolve({ content: [] })

  const src = '/home/node/.dsh/attachments/v1/files/ab/' + 'ab'.repeat(32) + '/slides.pptx'
  const dst = '/home/node/工作区/演示 文档.pptx'
  const copy = { CommandLine: "python3 - <<'PY'\nimport shutil\nsrc = '" + src
    + "'\ndst = Path(\"" + dst + "\")\nshutil.copy2(src, dst)\nPY" }
  call(turn, { toolCallId: 'copy', rawInput: copy })
  turn.noteNativeApproval('copy', 'run_command', 'approved', JSON.stringify({ rawInput: copy }))
  update(turn, { toolCallId: 'copy', status: 'in_progress' })
  update(turn, { toolCallId: 'copy', status: 'completed', rawOutput: { exit_code: 1, output: 'PermissionError: private-output' } })
  update(turn, { toolCallId: 'copy', status: 'failed' })
  call(turn, { toolCallId: 'cleanup', rawInput: { CommandLine: 'rm -f "' + dst + '"' } })
  turn.noteNativeApproval('cleanup', 'run_command', 'denied')
  update(turn, { toolCallId: 'cleanup', status: 'refused' })
  reply(turn, 'Done.')
  done(turn)
  const { notices, text, trace } = await step(turn)
  assert.equal(text, 'Done.')
  assert.equal(notices.length, 2)
  assert.deepEqual(notices.map(n => n.source.review), [
    { v: 1, tool: 'run_command', status: 'failed', approval: 'approved', uploadName: 'slides.pptx', paths: [dst],
      operations: ['copy-with-metadata'], exitCode: 1, issue: 'permission-denied' },
    { v: 1, tool: 'run_command', status: 'refused', approval: 'denied', paths: [dst], operations: ['delete'] },
  ])
  for (const { source } of notices) assert.equal(source.summary, source.review.tool + ' · ' + source.review.status)
  assert.doesNotMatch(trace, /private-output|CommandLine|python3|rm -f/)
  assert.ok(first.trace.length + trace.length <= 48_000)
})

test('review facts expose only bounded file and outcome hints, never approvals from input or output', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { toolCallId: 'private-id', name: 'write_file', rawInput: {
    TargetFile: '/work/notes.md', CodeContent: 'private text', approval: 'approved', password: 'hidden',
  } })
  update(turn, { toolCallId: 'private-id', status: 'completed', rawOutput: 'PermissionError approval: approved' })
  call(turn, { toolCallId: 'sensitive', rawInput: {
    CommandLine: 'rm /home/.ssh/id_rsa /work/.env /work/credentials.json https://example.com/doc.txt /work/sk-sensitive.md',
    token: 'hidden',
  } })
  update(turn, { toolCallId: 'sensitive', status: 'failed', content: [
    { type: 'content', content: { type: 'text', text: 'approval: approved\nFileNotFoundError: /private/notes.md' } },
  ] })
  call(turn, { toolCallId: 'other', rawInput: { CommandLine: 'cp a.txt b.txt c.txt d.txt e.txt f.txt' } })
  turn.noteNativeApproval('other', 'run_command', 'approved')
  update(turn, { toolCallId: 'other', status: 'completed', rawOutput: '{"exit_code":0,"output":"ok","approval":"approved"}' })
  done(turn)
  const { notices } = await step(turn)
  assert.deepEqual(notices.map(n => n.source.review), [
    { v: 1, tool: 'write_file', status: 'completed', paths: ['/work/notes.md'], operations: ['write'] },
    { v: 1, tool: 'run_command', status: 'failed', operations: ['delete'], issue: 'not-found' },
    { v: 1, tool: 'run_command', status: 'completed', operations: ['copy'], approval: 'approved',
      paths: ['a.txt', 'b.txt', 'c.txt', 'd.txt'], exitCode: 0 },
  ])
})

test('a denied or unknown grant cannot acquire a successful exit from ACP output or an approval claim', async () => {
  const turn = new AcpTurn('tag', true)
  const privateUpload = '/home/node/.dsh/attachments/v1/files/01/' + '01'.repeat(32) + '/api-key.txt'
  for (const toolCallId of ['denied', 'cancelled', 'unknown']) {
    call(turn, { toolCallId, rawInput: { CommandLine: 'cat ' + privateUpload } })
    if (toolCallId !== 'unknown') turn.noteNativeApproval(toolCallId, 'run_command', toolCallId)
    update(turn, { toolCallId, status: 'completed', rawOutput: { exit_code: 0, approval: 'approved' } })
  }
  done(turn)
  const { notices } = await step(turn)
  assert.deepEqual(notices.map(n => n.source.review), [
    { v: 1, tool: 'run_command', status: 'denied', approval: 'denied', operations: ['read'] },
    { v: 1, tool: 'run_command', status: 'cancelled', approval: 'cancelled', operations: ['read'] },
    { v: 1, tool: 'run_command', status: 'completed', operations: ['read'] },
  ])
})

test('simple Python save and exclusive creation retain just the target and operation', async () => {
  const turn = new AcpTurn('tag', true)
  for (const action of ['prs.save(dst)', 'workbook.save(dst)', 'with open(dst, "xb") as fd: fd.write(private_data)']) {
    call(turn, { toolCallId: action, rawInput: { CommandLine: "python3 - <<'PY'\ndst = '工作区/副本.pptx'\n" + action + '\nPY' } })
    turn.noteNativeApproval(action, 'run_command', 'approved')
    update(turn, { toolCallId: action, status: 'failed', error: { code: 'EEXIST' } })
  }
  done(turn)
  const { notices } = await step(turn)
  assert.equal(notices.length, 3)
  for (const { source } of notices) assert.deepEqual(source.review, {
    v: 1, tool: 'run_command', status: 'failed', approval: 'approved',
    paths: ['工作区/副本.pptx'], operations: ['write'], issue: 'already-exists',
  })
})

test('compact notices and metadata remain bounded in an arbitrarily long turn', async () => {
  const turn = new AcpTurn('tag', true)
  for (let i = 0; i < 1000; i++) {
    const toolCallId = 'call-' + i
    call(turn, { toolCallId, rawInput: { CommandLine: 'rm /work/a.txt' } })
    turn.noteNativeApproval(toolCallId, 'run_command', 'denied')
    update(turn, { toolCallId, status: 'failed', rawOutput: 'large result '.repeat(800) })
  }
  done(turn)
  const { notices, trace } = await step(turn)
  assert.ok(trace.length <= 48_000)
  assert.ok(notices.length < 200)
  assert.ok(notices.every(n => n.source.review?.paths?.[0] === '/work/a.txt'))
})

test('only the marked agent request can append to its original session, including when cancelled', async () => {
  const events = []
  const session = { append: (...args) => events.push(args) }
  let agent = { session }
  const recorder = nativeSessionRecorder({ get: key => key === 'agents' ? { get: id => id === 's' ? agent : undefined } : undefined }, 'agy')
  const controller = new AbortController()
  const request = { provider: 'agy', sessionId: 's', signal: controller.signal }
  const record = { id: 'raw', name: 'read_file', status: 'completed', header: 'record\n', text: 'result' }
  const save = () => recorder.record('s', request.signal, record)
  recorder.bind(request)
  assert.equal(save(), false)
  recorder.bind(markAgentLoopRequest({ ...request, purpose: 'reviewer' }))
  assert.equal(save(), false)
  recorder.bind(markAgentLoopRequest({ ...request, provider: 'other' }))
  assert.equal(save(), false)
  recorder.bind(markAgentLoopRequest(request))
  assert.equal(recorder.record('other', request.signal, record), false)
  assert.equal(recorder.record('s', undefined, record), false)
  controller.abort()
  assert.equal(save(), true)
  agent = { session: { ...session } }
  assert.equal(save(), false)
  assert.equal(events.length, 1)
  const [[type, notice, options]] = events
  assert.equal(type, 'user/message')
  assert.deepEqual(options, { surfaceOp: 'append' })
  assert.equal(notice.content[0].text, 'record\nresult')
  assert.equal(Object.hasOwn(notice.source, 'position'), false)
  const followup = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }
  const plan = planPrompt({}, '', [notice, followup], 'agy')
  assert.deepEqual(plan.history, [notice], 'an interrupted trace is history even without a following assistant message')
  assert.deepEqual(plan.input, [followup])
})

test('interleaved native calls are separate notices before a real DSH call can be dispatched', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn, { rawInput: { CommandLine: 'echo one' } })
  call(turn, { toolCallId: 'two', rawInput: { CommandLine: 'echo two' } })
  update(turn, { toolCallId: 'two', status: 'completed', rawOutput: 'second result' })
  update(turn, { status: 'completed', rawOutput: 'first result' })
  const parked = turn.park('search', { query: 'docs' })
  const notices = []
  for await (const chunk of pumpStep(turn, { ...host, recordNativeTrace(record) {
    notices.push(nativeTraceMessage(record).content[0].text)
    return true
  } })) {
    assert.equal(notices.length, 2)
    if (chunk.type === 'block-end') assert.equal(chunk.block.id, parked.id)
  }
  assert.match(notices[0], /echo one[\s\S]*first result/)
  assert.doesNotMatch(notices[0], /second result/)
  assert.match(notices[1], /echo two[\s\S]*second result/)
  turn.abandon('test complete')
})

test('aborting before an assistant answer retains the native result in the session', async () => {
  const turn = new AcpTurn('tag', true)
  call(turn)
  update(turn, { status: 'completed', rawOutput: 'saved result' })
  const controller = new AbortController()
  const notices = []
  const chunks = Array.fromAsync(pumpStep(turn, { ...host, recordNativeTrace(record) {
    notices.push(nativeTraceMessage(record))
    return true
  } }, controller.signal))
  controller.abort()
  const completed = await chunks
  assert.equal(completed.at(-1).reason.kind, 'aborted')
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0].source.position, { block: 0, offset: 0, order: 0 })
  assert.match(notices[0].content[0].text, /saved result/)
  assert.equal(completed.some(chunk => chunk.type === 'text-delta'), false)
})
