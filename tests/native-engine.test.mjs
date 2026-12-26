// Contract and end-to-end tests for Native Agent Engine Mode (`engineMode: 'bridge' | 'native'`).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execSync, spawn } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { AntigravityAdapter } from '../lib/adapter.js'
import { asEngineMode, Config, current, ENGINE_MODES } from '../lib/config.js'
import { approveNativeTool } from '../lib/index.js'
import { nativeApprovals } from '../lib/native-approval.js'
import {
  extractNativeSessionContext, nativeBridgeSystemPrompt, prepareNativeRequest,
} from '../lib/history.js'
import { nativeTraceMessage } from '../lib/native-trace.js'
import { NATIVE_TOOL_NAMES } from '../lib/native-tools.js'
import { prepareHome } from '../lib/preflight.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
const expectedPluginVersion = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
chmodSync(fake, 0o755)
const runtimes = []
const tempDirs = []

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeRuntime({ config: configExtra = {}, host = {}, plan, env: envExtra = {}, onSpawnEnv } = {}) {
  const home = makeTempDir('agy-native-test-')
  const log = join(home, 'prompts.jsonl')
  const initLog = join(home, 'init.jsonl')
  const argvLog = join(home, 'argv.jsonl')
  const procCwdLog = join(home, 'proc-cwd.jsonl')
  const lifecycleLog = join(home, 'lifecycle.jsonl')
  const mcpLog = join(home, 'mcp.jsonl')
  const infoLogs = []
  const warnLogs = []
  const config = {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: fake,
    home,
    accounts: [{
      id: 'default', displayName: '', home: '', enabled: true, env: {},
      contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1,
    }],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 16,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 80,
    keepAliveMs: 1_000,
    longDecodeContinuations: 3,
    warmup: false,
    quotaTtlMs: 60_000,
    ...configExtra,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd, env) => {
      onSpawnEnv?.(env)
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: {
          ...process.env,
          DSH_AGY_RESULT_PORT: env?.DSH_AGY_RESULT_PORT,
          DSH_AGY_RESULT_TOKEN: env?.DSH_AGY_RESULT_TOKEN,
          FAKE_AGY_LOG: log,
          FAKE_AGY_INIT: initLog,
          FAKE_AGY_ARGV: argvLog,
          FAKE_AGY_PROC_CWD: procCwdLog,
          FAKE_AGY_LIFECYCLE: lifecycleLog,
          FAKE_AGY_MCP: mcpLog,
          ...(plan === undefined ? {} : { FAKE_AGY_PLAN: JSON.stringify(plan) }),
          ...envExtra,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 1.5.5' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: {
      info: msg => infoLogs.push(msg),
      warn: msg => warnLogs.push(msg),
    },
    onModelsChanged: () => undefined,
    ...host,
  })
  runtimes.push(runtime)
  const readJsonl = file => existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []
  return {
    home,
    runtime,
    adapter: new AntigravityAdapter(runtime, 'Antigravity', () => true),
    prompts: () => readJsonl(log),
    inits: () => readJsonl(initLog),
    argvs: () => readJsonl(argvLog),
    procCwds: () => readJsonl(procCwdLog),
    lifecycle: () => readJsonl(lifecycleLog),
    mcps: () => readJsonl(mcpLog),
    infoLogs,
    warnLogs,
  }
}

after(async () => {
  for (const r of runtimes) await r.dispose()
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

const dshSysMsg = (id = 'sys-1') => ({
  id,
  role: 'system',
  content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.\nUse bash and read.' }],
  source: { kind: 'system-prompt' },
})

const runtimeCtxMsg = (id, { cwd, policy = 'workspace-write', workspaceRoot, additionalWritableRoots, teamIdentity, asSections = true }) => {
  const sections = []
  if (cwd !== undefined) {
    sections.push({ name: 'working-directory:current', text: `Current working directory: ${JSON.stringify(cwd)}.` })
  }
  if (policy === 'read-only') {
    sections.push({
      name: 'sandbox:policy',
      text: 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode.',
    })
  } else if (policy === 'workspace-write') {
    const root = workspaceRoot ?? cwd ?? '/workspace'
    const extra = additionalWritableRoots
      ? ` Additional writable directories: ${JSON.stringify(additionalWritableRoots)}.`
      : ''
    sections.push({
      name: 'sandbox:policy',
      text: `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(root)}.${extra} Some platform temporary areas may also be writable.`,
    })
  } else if (policy === 'danger-full-access') {
    sections.push({
      name: 'sandbox:policy',
      text: 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.',
    })
  }
  sections.push({
    name: 'subagent:identity',
    text: 'You are the root agent. Your name is "lead".',
  })
  if (teamIdentity !== undefined) {
    sections.push({ name: 'team:identity', text: teamIdentity })
  }
  const text = `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n${sections.map(s => s.text).join('\n\n')}`
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: asSections ? { kind: 'runtime-context', form: 'snapshot', sections } : { kind: 'runtime-context' },
  }
}

const agentsMdMsg = (id, rules) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: `<system-reminder>\n${rules}\n</system-reminder>` }],
  source: { kind: 'agent-instructions' },
})

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, content, model = 'gemini-4-argon') => ({
  id, role: 'assistant', content, source: { kind: 'model', provider: 'antigravity', model },
})
const toolMsg = (id, callId, text) => ({
  id, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], source: { kind: 'tool', callId },
})

const schema = (name, description = `Tool ${name}`) => ({
  name,
  description,
  parameters: { type: 'object', properties: { input: { type: 'string' } } },
})

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const finishOf = chunks => chunks.at(-1)
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const reasoningOf = chunks => chunks.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
const callsOf = chunks => chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
const assistantFrom = (id, chunks, model) => assistant(id, chunks.filter(c => c.type === 'block-end').map(c => c.block), model)

test('Config schema defaults engineMode to native and validates ENGINE_MODES', () => {
  assert.deepEqual(ENGINE_MODES, ['bridge', 'native'])
  assert.equal(current(Config({}).engineMode), 'native')
  assert.equal(current(Config({ engineMode: 'bridge' }).engineMode), 'bridge')
  assert.equal(current(Config({ engineMode: 'native' }).engineMode), 'native')
  assert.equal(asEngineMode('bridge'), 'bridge')
  assert.equal(asEngineMode('native'), 'native')
  assert.equal(asEngineMode('other'), undefined)
  assert.equal(asEngineMode(42), undefined)
})

test('prepareHome syncs userSettings.useAiCredits into isolated config.json and settings.json fallback', () => {
  const userHome = makeTempDir('agy-user-home-')
  const isolatedHome = makeTempDir('agy-isolated-home-')
  mkdirSync(join(userHome, '.gemini', 'config'), { recursive: true })
  writeFileSync(
    join(userHome, '.gemini', 'config', 'config.json'),
    JSON.stringify({ userSettings: { themeMode: 'DARK', useAiCredits: true } }),
  )
  // Seed pre-existing keys in isolated config/config.json to verify merge preservation.
  mkdirSync(join(isolatedHome, 'config'), { recursive: true })
  writeFileSync(
    join(isolatedHome, 'config', 'config.json'),
    JSON.stringify({ customTopKey: 'kept', userSettings: { existingPref: 'kept', useAiCredits: false } }),
  )

  prepareHome(isolatedHome, userHome)

  const mergedConfig = JSON.parse(readFileSync(join(isolatedHome, 'config', 'config.json'), 'utf8'))
  assert.equal(mergedConfig.customTopKey, 'kept')
  assert.equal(mergedConfig.userSettings.existingPref, 'kept')
  assert.equal(mergedConfig.userSettings.useAiCredits, true)

  // With no antigravity-cli/settings.json in userHome, useG1Credits falls back to useAiCredits.
  const agySettings = JSON.parse(readFileSync(join(isolatedHome, 'agy', 'settings.json'), 'utf8'))
  const cliSettings = JSON.parse(readFileSync(join(isolatedHome, 'antigravity-cli', 'settings.json'), 'utf8'))
  assert.equal(agySettings.useG1Credits, true)
  assert.equal(cliSettings.useG1Credits, true)

  // Host antigravity-cli/settings.json useG1Credits takes precedence over config.json fallback on fresh homes.
  const isolatedHome2 = makeTempDir('agy-isolated-home2-')
  mkdirSync(join(userHome, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(join(userHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ useG1Credits: false }))
  prepareHome(isolatedHome2, userHome)
  assert.equal(JSON.parse(readFileSync(join(isolatedHome2, 'agy', 'settings.json'), 'utf8')).useG1Credits, false)
  assert.equal(JSON.parse(readFileSync(join(isolatedHome2, 'config', 'config.json'), 'utf8')).userSettings.useAiCredits, true)
})

test('prepareHome with an explicit empty allowlist disables built-ins while retaining the native default components', () => {
  const home = makeTempDir('agy-bridge-clean-')
  const nativeFile = join(home, 'config', 'plugins', 'dsh-native', 'agents', 'dsh-native.md')
  prepareHome(home, home, 'native', [])
  const native = readFileSync(nativeFile, 'utf8')
  assert.match(native, /^name: dsh-native$/m)
  assert.match(native, /^tools: \[\]$/m)
  assert.match(native, /^excludeDefaultComponents: false$/m)
  assert.match(native, /^commandExecutionPolicy: "off"$/m)
  assert.match(native, /^subagent: false$/m)
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge')), false)
  assert.equal(existsSync(join(home, 'agy', 'settings.json')), true)
  assert.equal(existsSync(join(home, 'agy', 'conversations')), true)

  // Switching to bridge mode installs the dedicated bridge agent.
  prepareHome(home, home, 'bridge')
  assert.equal(existsSync(nativeFile), false)
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge', 'plugin.json')), true)
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md')), true)

  // Switching back removes both `config/plugins/dsh-bridge` and `agy/plugin_data/dsh-bridge`,
  //    leaving `agy/settings.json` and `agy/conversations` intact.
  mkdirSync(join(home, 'agy', 'plugin_data', 'dsh-bridge'), { recursive: true })
  writeFileSync(join(home, 'agy', 'plugin_data', 'dsh-bridge', 'state.json'), '{"legacy":true}')
  prepareHome(home, home, 'native', [])
  assert.equal(readFileSync(nativeFile, 'utf8'), native)
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge')), false)
  assert.equal(existsSync(join(home, 'agy', 'plugin_data', 'dsh-bridge')), false)
  assert.equal(existsSync(join(home, 'agy', 'settings.json')), true)
  assert.equal(existsSync(join(home, 'agy', 'conversations')), true)
})

test('extractNativeSessionContext, prepareNativeRequest, and nativeBridgeSystemPrompt handle sections, plain text, and teamIdentity', () => {
  const msgs = [
    dshSysMsg('s1'),
    agentsMdMsg('inst-1', 'RULE_ONE: keep exports documented.'),
    runtimeCtxMsg('rc-1', {
      cwd: '/old/dir',
      policy: 'read-only',
    }),
    runtimeCtxMsg('rc-2', {
      cwd: '/proj/with "quotes" & spaces',
      policy: 'workspace-write',
      workspaceRoot: '/proj/with "quotes" & spaces',
      additionalWritableRoots: ['/shared/dir[1]', '/shared/worktrees'],
      asSections: false,
    }),
    user('u-1', 'Fix the bug'),
  ]

  const ctx = extractNativeSessionContext(msgs)
  assert.deepEqual(ctx, { cwd: '/proj/with "quotes" & spaces' })

  const prepared = prepareNativeRequest({
    provider: 'antigravity',
    model: 'gemini-4-carbon',
    sessionId: 'S-native-context',
    system: 'You are an AI agent powered by DeepSeek Harness.',
    messages: msgs,
  })
  assert.equal(prepared.rulesText, 'RULE_ONE: keep exports documented.')
  assert.deepEqual(prepared.messages.map(m => m.id), ['rc-1', 'rc-2', 'u-1'])
  assert.match(prepared.messages[0].content[0].text, /read-only/)
  assert.match(prepared.messages[1].content[0].text, /workspace-write.*Additional writable directories/)
  assert.doesNotMatch(prepared.messages[1].content[0].text, /You are the root agent/)

  // Retain the policy and team identity together, without the loop identity.
  const withTeam = prepareNativeRequest({
    provider: 'antigravity',
    model: 'gemini-4-carbon',
    messages: [
      dshSysMsg('s1'),
      runtimeCtxMsg('rc-team', {
        cwd: '/proj/team',
        policy: 'workspace-write',
        teamIdentity: 'You are teammate "worker-1" on the shared task board.',
      }),
      user('u-team', 'Claim task 1'),
    ],
  })
  assert.deepEqual(withTeam.sessionContext, {
    cwd: '/proj/team',
    teamIdentity: 'You are teammate "worker-1" on the shared task board.',
  })
  assert.deepEqual(withTeam.messages.map(m => m.id), ['rc-team', 'u-team'])
  assert.match(withTeam.messages[0].content[0].text, /workspace-write[\s\S]*You are teammate "worker-1"/)

  const prompt = nativeBridgeSystemPrompt('RULE_ONE', '### mcp_dsh_subagent\nDelegate work.')
  assert.doesNotMatch(prompt, /primary model of a DeepSeek Harness/)
  for (const name of ['read', 'edit', 'write', 'bash', 'wait_agent', 'subagent']) {
    assert.ok(prompt.includes(`mcp_dsh_${name}`), `missing MCP tool guidance for ${name}`)
  }
  assert.doesNotMatch(prompt, /HOME=|isolated account cache directory/)
  assert.match(prompt, /<user_rules>\nRULE_ONE\n<\/user_rules>/)
  assert.match(prompt, /<mcp_tool_contracts>[\s\S]*mcp_dsh_subagent[\s\S]*<\/mcp_tool_contracts>/)
})

test('native with all built-ins excluded retains its client identity and cwd, exposes all DSH tools and resumes the same ACP session', async () => {
  const projectDir = makeTempDir('agy-native-proj-')
  const canonicalProjectDir = realpathSync(projectDir)

  const oversizedSubagent = {
    name: 'subagent',
    description: `${'Delegate isolated coding tasks to a dedicated background subagent. '.repeat(28)}NEVER_POLL_SUBAGENT.`,
    parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'Task prompt.' } }, required: ['prompt'] },
  }
  const todoWrite = {
    name: 'todo_write',
    description: 'Record todo progress items',
    parameters: { type: 'object', properties: { todos: { type: 'array' } }, required: ['todos'] },
  }
  const customPlugin = schema('feishu_doc_read', 'Read a Feishu cloud document')

  const plan = [
    {
      thought: 'Recording the task.',
      tool: { name: 'todo_write', args: { todos: [{ content: 'Read sample.txt', status: 'pending' }] } },
      afterTool: {
        thought: 'Checking the update.',
        text: 'The task is on the list.',
      },
    },
    {
      thought: 'Answering follow-up in the same ACP session.',
      text: 'Follow-up answered without rebuild.',
    },
  ]

  const { adapter, runtime, prompts, inits, argvs, procCwds, lifecycle, infoLogs } = makeRuntime({
    config: { engineMode: 'native', nativeExcludedTools: NATIVE_TOOL_NAMES },
    plan,
  })
  assert.equal(runtime.status().engineMode, 'native')

  const workspaceTools = [
    'read', 'write', 'edit', 'bash', 'glob', 'grep', 'working_directory',
    'job_list', 'job_output', 'job_kill', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  ]
  const tools = [...workspaceTools.map(name => schema(name)), oversizedSubagent, todoWrite, customPlugin]
  const baseReq = {
    provider: 'antigravity',
    model: 'gemini-4-argon',
    reasoningEffort: 'high',
    sessionId: 'S-native-e2e',
    system: 'You are an AI agent powered by DeepSeek Harness.\nInternal loop prompt that must not leak.',
    tools,
  }
  const turn1Msgs = [
    dshSysMsg('sys-0'),
    runtimeCtxMsg('rc-1', { cwd: projectDir, policy: 'workspace-write', workspaceRoot: projectDir }),
    agentsMdMsg('inst-1', 'WORKSPACE_RULE: keep responses concise.'),
    user('u-1', 'Add reading sample.txt to my to-do list.'),
  ]

  // DSH receives a normal tool call and the MCP request waits for its result.
  const step1 = await collect(adapter.stream({ ...baseReq, messages: turn1Msgs }))
  assert.equal(finishOf(step1).reason.kind, 'tool-calls')
  const [todoCall] = callsOf(step1)
  assert.equal(todoCall.name, 'todo_write')

  const spawnedArgv = argvs()[0]
  assert.equal(spawnedArgv[spawnedArgv.indexOf('--agent') + 1], 'dsh-native')
  assert.equal(spawnedArgv.includes('--override_user_agent_name'), false, `native argv must omit --override_user_agent_name: ${JSON.stringify(spawnedArgv)}`)
  assert.deepEqual(inits()[0].clientInfo, { name: 'deepseek-harness', version: expectedPluginVersion })
  await new Promise(r => setTimeout(r, 30))
  assert.ok(infoLogs.some(line => line.includes('engineMode=native')))

  assert.equal(reasoningOf(step1), 'Recording the task.')
  assert.equal(textOf(step1), '')

  const p1 = prompts()[0]
  assert.equal(procCwds()[0], canonicalProjectDir)
  assert.equal(p1.cwd, canonicalProjectDir)
  assert.deepEqual(p1.tools, [...workspaceTools, 'subagent', 'todo_write', 'feishu_doc_read', 'dsh_await_result', 'dsh_call_tool'])
  assert.doesNotMatch(p1.system, /powered by DeepSeek Harness/)
  assert.doesNotMatch(p1.system, /primary model of a DeepSeek Harness/)
  assert.ok(p1.system.includes(canonicalProjectDir), 'nativeBridgeSystemPrompt names canonical effectiveCwd')
  assert.match(p1.system.replaceAll('\u200b', ''), /<user_rules>\nWORKSPACE_RULE: keep responses concise\.\n<\/user_rules>/)
  assert.match(p1.system, /<mcp_tool_contracts>[\s\S]*NEVER_POLL_SUBAGENT[\s\S]*<\/mcp_tool_contracts>/)
  assert.match(p1.text, /Current DSH file policy: workspace-write/)
  assert.ok(p1.text.endsWith('Add reading sample.txt to my to-do list.'))

  // Turn 1, Step 2: deliver todo_write result -> completes Turn 1 in the same prompt.
  const afterToolMsgs = [
    ...turn1Msgs,
    assistantFrom('a-1', step1),
    toolMsg('t-1', todoCall.id, 'todo recorded'),
  ]
  const step2 = await collect(adapter.stream({ ...baseReq, messages: afterToolMsgs }))
  assert.equal(finishOf(step2).reason.kind, 'stop')
  assert.equal(
    textOf(step2),
    'RESULT(todo_write)=todo recordedThe task is on the list.',
  )
  assert.equal(prompts().length, 1, 'tool result resumed the live ACP prompt')

  // Turn 2: follow-up user turn (even with an in-history system update and refreshed runtime-context snapshot) reuses the exact same ACP session (rebuild: false)!
  const turn2Msgs = [
    ...afterToolMsgs,
    assistantFrom('a-2', step2),
    dshSysMsg('sys-in-history-2'),
    runtimeCtxMsg('rc-2', { cwd: projectDir, policy: 'read-only' }),
    user('u-2', 'Which file is on the list?'),
  ]
  const turn2 = await collect(adapter.stream({ ...baseReq, messages: turn2Msgs }))
  assert.equal(finishOf(turn2).reason.kind, 'stop')
  assert.equal(textOf(turn2), 'Follow-up answered without rebuild.')
  assert.equal(prompts().length, 2)
  assert.equal(prompts()[1].session, p1.session, 'Turn 2 reused the exact same ACP sessionId')
  assert.doesNotMatch(prompts()[1].text, /<dsh_history>/, 'Turn 2 sent incremental input with rebuild: false')
  assert.match(prompts()[1].text, /Current DSH file policy: read-only/)
  assert.doesNotMatch(prompts()[1].text, /workspace-write/)
  assert.ok(prompts()[1].text.endsWith('Which file is on the list?'))
  assert.equal(lifecycle().filter(e => e.op === 'new').length, 1)
})

test('native routes read and bash to DSH and preserves both tool results across a mid-turn provider switch', async () => {
  const projectDir = makeTempDir('agy-handoff-')
  const readArgs = { file_path: 'sample.txt' }
  const bashArgs = { command: 'npm test', description: 'Run project tests' }
  const { adapter, prompts } = makeRuntime({
    config: { engineMode: 'native', nativeExcludedTools: ['read_file', 'run_command'] },
    plan: [
      {
        tool: { name: 'read', args: readArgs },
        afterTool: { tool: { name: 'bash', args: bashArgs } },
      },
      { text: 'Resumed with the test refusal in context.' },
    ],
  })
  const base = {
    provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-handoff',
    tools: [
      { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
      {
        name: 'bash', description: 'Run a command',
        parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } } },
      },
    ],
  }
  const messages = [dshSysMsg(), runtimeCtxMsg('rc', { cwd: projectDir }), user('u1', 'Inspect sample.txt and test the project.')]
  // Use DSH's own stream assembler and result constructors, as the agent loop does.
  const step = async (name, args, output, isError) => {
    const assembler = new BlockAssembler()
    const chunks = await collect(adapter.stream({ ...base, messages: [...messages] }))
    for (const chunk of chunks) assembler.push(chunk)
    assert.equal(assembler.finish.kind, 'tool-calls')
    const message = assembler.message({ provider: base.provider, model: base.model })
    const calls = message.content.filter(b => b.type === 'tool-call')
    assert.equal(calls.length, 1)
    const [call] = calls
    assert.equal(call.name, name)
    assert.deepEqual(JSON.parse(call.arguments), args)
    assert.ok(chunks.some(c => c.type === 'tool-call-delta' && c.id === call.id && c.name === name))
    messages.push(message, createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: output }], isError }))
    return call.id
  }
  const readId = await step('read', readArgs, 'sample contents', false)
  const bashId = await step('bash', bashArgs, 'User denied command execution', true)
  assert.notEqual(readId, bashId)
  assert.equal(prompts().length, 1)

  // The next provider takes over immediately after DSH's denial, while the original MCP call is still parked.
  const saved = JSON.parse(JSON.stringify(messages))
  assert.deepEqual(saved.filter(m => m.role === 'tool').map(m => [m.toolCallId, m.isError]), [[readId, false], [bashId, true]])
  saved.push(createAssistantMessage({
    source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    content: [{ type: 'text', text: 'Reviewed the file. The test command was denied.' }],
  }))
  saved.push(user('u2', 'Continue from that review.'))
  const resumed = await collect(adapter.stream({ ...base, messages: saved }))
  assert.equal(finishOf(resumed).reason.kind, 'stop')
  assert.deepEqual(callsOf(resumed), [], 'returning to native must not dispatch historical tools again')
  const [first, next] = prompts()
  assert.equal(prompts().length, 2)
  assert.notEqual(next.session, first.session)
  assert.match(next.text, /<dsh_history>/)
  assert.ok(next.text.includes(`<tool_call id="${readId}" name="mcp_dsh_read">\n${JSON.stringify(readArgs)}`))
  assert.ok(next.text.includes(`<tool_result id="${readId}">\nsample contents`))
  assert.ok(next.text.includes(`<tool_call id="${bashId}" name="mcp_dsh_bash">\n${JSON.stringify(bashArgs)}`))
  assert.ok(next.text.includes(`<tool_result id="${bashId}" error="true">\nUser denied command execution`))
  assert.equal(next.text.match(/<tool_call /g)?.length, 2)
  assert.match(next.text, /Reviewed the file\. The test command was denied\.[\s\S]*<\/dsh_history>[\s\S]*Continue from that review\./)
})

test('a denied DSH bash result resumes the parked native request once, without a second tool dispatch', async () => {
  const { adapter, prompts } = makeRuntime({ config: { engineMode: 'native', nativeExcludedTools: ['run_command'] } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-deny-bash', tools: [schema('bash')] }
  const messages = [user('u1', 'NAMEONLYCALL bash {"command":"pwd","description":"Show current directory"}')]
  const first = await collect(adapter.stream({ ...base, messages }))
  assert.equal(finishOf(first).reason.kind, 'tool-calls')
  assert.deepEqual(callsOf(first).map(c => c.name), ['bash'])
  messages.push(assistantFrom('a1', first), { ...toolMsg('t1', callsOf(first)[0].id, 'Approval denied'), isError: true })
  const result = await collect(adapter.stream({ ...base, messages }))
  assert.equal(finishOf(result).reason.kind, 'stop')
  assert.equal(textOf(result), 'RESULT(bash)=Approval denied')
  assert.deepEqual(callsOf(result), [])
  assert.equal(prompts().length, 1)
})

test('excluded native tools and spoofed MCP requests are refused under all DSH workspace policies', async () => {
  const projectDir = makeTempDir('agy-perm-proj-')
  const { adapter } = makeRuntime({ config: { engineMode: 'native', nativeExcludedTools: NATIVE_TOOL_NAMES } })
  const builtins = [
    { name: 'read_file', kind: 'read', rawInput: { Path: 'a.txt' } },
    { name: 'search_web', kind: 'search', rawInput: { query: 'acp' } },
    { name: 'list_resources', kind: 'read', rawInput: {} },
    { name: 'write_file', kind: 'edit', rawInput: { Path: join(projectDir, 'a.txt') } },
    { name: 'edit_file', kind: 'edit', rawInput: { Path: '../outside.txt' } },
    { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } },
    { name: 'run_command', kind: 'other', noReport: true, rawInput: {} },
  ]
  const directives = [...builtins.map(spec => `BUILTIN ${JSON.stringify(spec)}`), 'SPOOFCALL bash {"command":"ls"}']
  for (const policy of ['read-only', 'workspace-write', 'danger-full-access']) {
    const chunks = await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-argon',
      sessionId: `S-perm-${policy}`,
      tools: ['read', 'write', 'edit', 'bash'].map(name => schema(name)),
      messages: [
        dshSysMsg(),
        runtimeCtxMsg('rc', { cwd: projectDir, policy }),
        user('u1', directives.join('\n')),
      ],
    }))
    assert.equal(finishOf(chunks).reason.kind, 'stop')
    assert.deepEqual(callsOf(chunks), [])
    assert.match(reasoningOf(chunks), /read_file/)
    assert.doesNotMatch(textOf(chunks), /Antigravity tool history/)
    const reply = textOf(chunks).slice(textOf(chunks).indexOf('BUILTIN('))
    assert.deepEqual(reply.split(' | '), [
      ...builtins.map(({ name }) => `BUILTIN(${name})=PERMISSION_REJECTED`),
      'RESULT(bash)=PERMISSION_REJECTED',
    ], policy)
  }
})

test('native allows only a one-time MCP loading probe after a successful handshake', async () => {
  for (const handshake of [true, false]) {
    const { adapter } = makeRuntime({ env: handshake ? {} : { FAKE_AGY_NO_HANDSHAKE: '1' } })
    const result = await collect(adapter.stream({
      provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'probe',
      tools: [schema('bash')], messages: [user('u1', 'PROBECALL')],
    }))
    assert.equal(textOf(result), handshake ? 'PROBE_OK:allow-once' : 'PROBE_DENIED:reject-once')
    assert.deepEqual(callsOf(result), [])
  }
})

test('live configure({ engineMode }) and idle native frontCwd changes restart ACP slots cleanly without disrupting concurrent sessions', async () => {
  const projectDir = makeTempDir('agy-switch-proj-')
  const canonicalDir1 = realpathSync(projectDir)
  const { home, adapter, runtime, argvs, inits, procCwds, prompts } = makeRuntime({ config: { engineMode: 'bridge' } })

  const req = (id, text, sessionId = 'S-live-switch', cwd = projectDir) => ({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId,
    tools: [schema('read'), schema('todo_write')],
    messages: [
      dshSysMsg(),
      runtimeCtxMsg('rc-switch', { cwd, policy: 'workspace-write', workspaceRoot: cwd }),
      user(id, text),
    ],
  })

  // 1. Starts in bridge mode with `--agent dsh-bridge`, UA override, `antigravity` clientInfo, and isolated workspace cwd.
  await collect(adapter.stream(req('u1', 'hello bridge')))
  assert.equal(argvs().length, 1)
  assert.equal(argvs()[0].includes('--agent'), true)
  assert.equal(argvs()[0][argvs()[0].indexOf('--agent') + 1], 'dsh-bridge')
  assert.equal(argvs()[0].includes('--override_user_agent_name'), true)
  assert.deepEqual(inits()[0].clientInfo, { name: 'antigravity', version: '1.5.5' })
  assert.notEqual(prompts()[0].cwd, canonicalDir1)
  assert.deepEqual(prompts()[0].tools, ['read', 'todo_write', 'dsh_await_result', 'dsh_call_tool'])
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md')), true)

  // 2. Live switch to native mode stops the bridge AcpProcess cleanly without setting an error,
  //    cleans existing `dsh-bridge` state from the isolated home, and spawns `agy acp`
  //    with `--agent dsh-native`, identifying as `deepseek-harness`
  //    directly inside canonicalDir1.
  mkdirSync(join(home, 'agy', 'plugin_data', 'dsh-bridge'), { recursive: true })
  writeFileSync(join(home, 'agy', 'plugin_data', 'dsh-bridge', 'state.json'), '{}')
  const statusNative = runtime.configure({ engineMode: 'native' })
  assert.equal(statusNative.engineMode, 'native')
  assert.equal(statusNative.error, undefined)
  assert.equal(statusNative.state, 'idle')

  await collect(adapter.stream(req('u2', 'hello native')))
  assert.equal(argvs().length, 2, 'switching engineMode spawned a fresh agy acp front')
  assert.equal(argvs()[1][argvs()[1].indexOf('--agent') + 1], 'dsh-native')
  assert.equal(argvs()[1].includes('--override_user_agent_name'), false)
  assert.deepEqual(inits()[1].clientInfo, { name: 'deepseek-harness', version: expectedPluginVersion })
  assert.equal(procCwds()[1], canonicalDir1)
  assert.equal(prompts()[1].cwd, canonicalDir1)
  assert.deepEqual(prompts()[1].tools, ['todo_write', 'dsh_await_result', 'dsh_call_tool'])
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge')), false)
  assert.equal(existsSync(join(home, 'agy', 'plugin_data', 'dsh-bridge')), false)

  // 3. Switching cwd on the sole session resets its session and restarts the idle native front in canonicalDir2.
  const projectDir2 = makeTempDir('agy-switch-proj2-')
  const canonicalDir2 = realpathSync(projectDir2)
  await collect(adapter.stream(req('u3', 'moved workspace', 'S-live-switch', projectDir2)))
  assert.equal(argvs().length, 3, 'idle native front restarts in the new canonical workspace')
  assert.equal(procCwds()[2], canonicalDir2)
  assert.equal(prompts()[2].cwd, canonicalDir2)

  // 4. Opening a second session in projectDir3 while S-live-switch still holds a live session on the slot
  //    keeps the running front alive (no disruption) and passes canonicalDir3 to session/new + nativeBridgeSystemPrompt.
  const projectDir3 = makeTempDir('agy-switch-proj3-')
  const canonicalDir3 = realpathSync(projectDir3)
  await collect(adapter.stream(req('u-other', 'concurrent repo', 'S-second-repo', projectDir3)))
  assert.equal(argvs().length, 3, 'front stays alive while another session is bound to it')
  assert.equal(prompts()[3].cwd, canonicalDir3)
  assert.ok(prompts()[3].system.includes(canonicalDir3))

  // 5. Switching back to bridge mode restarts with `--agent dsh-bridge`, UA override, and `antigravity` clientInfo.
  const statusBridge = runtime.configure({ engineMode: 'bridge' })
  assert.equal(statusBridge.engineMode, 'bridge')
  assert.equal(statusBridge.error, undefined)
  await collect(adapter.stream(req('u4', 'back to bridge')))
  assert.equal(argvs().length, 4)
  assert.equal(argvs()[3][argvs()[3].indexOf('--agent') + 1], 'dsh-bridge')
  assert.equal(argvs()[3].includes('--override_user_agent_name'), true)
  assert.deepEqual(inits()[3].clientInfo, { name: 'antigravity', version: '1.5.5' })
  assert.equal(existsSync(join(home, 'config', 'plugins', 'dsh-bridge', 'agents', 'dsh-bridge.md')), true)
})

test('session-index.json resumes native sessions in effectiveCwd via session/load and invalidates on engineMode or cwd change', async () => {
  const projectDir = makeTempDir('agy-persist-proj-')
  const canonicalDir = realpathSync(projectDir)
  let liveMode = 'native'
  const volatileEngineMode = { get: () => liveMode }
  const { adapter, prompts, mcps } = makeRuntime({
    config: { maxLiveSessions: 1, engineMode: volatileEngineMode },
  })
  const baseA = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-nat-persist-A', tools: [schema('read'), schema('todo_write')] }
  const baseB = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-nat-persist-B', tools: [schema('todo_write')] }

  const turn1Msgs = [
    dshSysMsg(),
    runtimeCtxMsg('rc-a1', { cwd: projectDir, policy: 'workspace-write', workspaceRoot: projectDir }),
    user('au-1', 'first native turn'),
  ]
  const a1 = await collect(adapter.stream({ ...baseA, messages: turn1Msgs }))
  const sessionA = prompts()[0].session
  assert.equal(prompts()[0].cwd, canonicalDir)

  // Evict S-nat-persist-A by running S-nat-persist-B under maxLiveSessions: 1.
  await collect(adapter.stream({
    ...baseB,
    messages: [dshSysMsg(), runtimeCtxMsg('rc-b1', { cwd: projectDir }), user('bu-1', 'evict A')],
  }))

  // Resume S-nat-persist-A in the same projectDir: uses session/load with canonicalDir and rebuild: false.
  const turn2Msgs = [...turn1Msgs, assistantFrom('aa-1', a1), user('au-2', 'resumed native turn')]
  const a2 = await collect(adapter.stream({ ...baseA, messages: turn2Msgs }))
  assert.equal(prompts().at(-1).session, sessionA)
  assert.equal(prompts().at(-1).cwd, canonicalDir)
  assert.doesNotMatch(prompts().at(-1).text, /<dsh_history>/)
  assert.ok(mcps().some(m => m.op === 'load' && m.session === sessionA && m.cwd === canonicalDir))

  // Flip volatile engineMode to 'bridge': ensureSlotReady restarts slot and persisted native session is invalidated.
  liveMode = 'bridge'
  const turn3Msgs = [...turn2Msgs, assistantFrom('aa-2', a2), user('au-3', 'after volatile bridge switch')]
  await collect(adapter.stream({ ...baseA, messages: turn3Msgs }))
  assert.notEqual(prompts().at(-1).session, sessionA)
  assert.match(prompts().at(-1).text, /<dsh_history>/)
})

test('live Native permissions bind temporary files to the ACP session and active DSH tools', async () => {
  const cwd = realpathSync(makeTempDir('agy-work-'))
  const asked = []
  const agent = { session: {} }
  const services = {
    agents: { get: id => id === 'dsh-id' ? agent : undefined },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
    approval: { async request(req) { asked.push(req.toolName); return 'rejected' } },
  }
  const ctx = { get: key => services[key] }
  const { home, adapter, prompts } = makeRuntime({ host: { approveNative: (...args) => approveNativeTool(ctx, ...args) } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'dsh-id', tools: [schema('skill')] }
  const first = [runtimeCtxMsg('rc', { cwd }), user('a', 'start')]
  const reply = await collect(adapter.stream({ ...base, messages: first }))
  const appDir = join(realpathSync(home), 'agy')
  const scratch = join(appDir, 'brain', prompts()[0].session, 'scratch')
  const defs = join(appDir, 'mcp', 'dsh')
  for (const dir of [scratch, defs]) mkdirSync(dir, { recursive: true })
  for (const tool of ['skill', 'removed']) writeFileSync(join(defs, tool + '.json'), '{}', { mode: 0o600 })
  const requests = [
    ['read_file', join(defs, 'skill.json')], ['read_file', join(defs, 'removed.json')],
    ['write_file', join(scratch, 'new.py')], ['write_file', join(appDir, 'brain', 'dsh-id', 'scratch', 'new.py')],
  ].map(([name, Path]) => 'BUILTIN ' + JSON.stringify({ name, rawInput: { Path } })).join('\n')
  const out = await collect(adapter.stream({ ...base, messages: [...first, assistantFrom('b', reply), user('c', requests)] }))
  assert.equal(prompts().at(-1).session, prompts()[0].session)
  assert.match(textOf(out), /BUILTIN\(read_file\)=ALLOWED.*BUILTIN\(read_file\)=PERMISSION_REJECTED/s)
  assert.match(textOf(out), /BUILTIN\(write_file\)=ALLOWED.*BUILTIN\(write_file\)=PERMISSION_REJECTED/s)
  assert.deepEqual(asked, ['read_file', 'write_file'])
})

test('a rejected Native call gets fixed rework guidance only on unanimous rework, without leaking review text', async () => {
  for (const hints of [['rework'], ['block'], ['rework', 'block'], ['rework', undefined]]) {
    const agent = { session: {} }
    let calls = 0
    const services = {
      agents: { get: () => agent },
      approval: { async request(req) {
        const meta = nativeApprovals.get(req)
        const kind = hints[calls++]
        if (kind) meta.reportDenial(kind)
        meta.showReview({ zh: 'PRIVATE_REASON', en: 'PRIVATE_REASON' })
        return 'rejected'
      } },
    }
    const ctx = { get: key => services[key] }
    const { adapter, prompts } = makeRuntime({
      host: { approveNative: (...args) => approveNativeTool(ctx, ...args) },
      plan: [{
        builtins: hints.map((_, index) => ({
          name: 'run_command', rawInput: { CommandLine: 'PRIVATE_COMMAND' }, title: 'PRIVATE_TITLE',
          abortOnReject: index === hints.length - 1,
        })),
      }, { text: 'Understood.' }],
    })
    const out = await collect(adapter.stream({
      provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'review-hints',
      tools: [schema('todo_write')], messages: [user('u1', 'Inspect the project.')],
    }))
    assert.equal(textOf(out), 'Understood.')
    assert.equal(calls, hints.length)
    const [initial, continuation] = prompts()
    assert.equal(continuation.session, initial.session)
    assert.doesNotMatch(continuation.text, /PRIVATE_|mcp_dsh_/)
    assert.match(continuation.text, /Do not retry/)
    if (hints.every(h => h === 'rework')) {
      assert.match(continuation.text, /materially safer alternative.*switch tools to bypass/)
    } else {
      assert.match(continuation.text, /blocked.*independent work/)
      assert.doesNotMatch(continuation.text, /safer alternative/)
    }
  }
})

test('native built-in permission denial that aborts session/prompt with zero text continues in-place instead of failing with EMPTY_RESPONSE', async () => {
  const projectDir = makeTempDir('agy-abort-reject-proj-')
  const plan = [
    // Round 1 of Turn 1: agy tries write_file('/var/empty/blocked.txt'), gets reject_once, and immediately ends session/prompt with zero text (real agy 1.5.5 behavior).
    {
      thought: 'Attempting write outside workspace.',
      builtin: {
        name: 'write_file',
        title: 'Write /var/empty/blocked.txt',
        kind: 'edit',
        rawInput: { Path: '/var/empty/blocked.txt' },
        abortOnReject: true,
      },
    },
    // The same ACP session gets a notice to use DSH tools.
    {
      thought: 'Switching to harness tools.',
      text: 'The built-in writer is disabled.',
    },
    // Turn 2 follow-up: reuses the exact same ACP session (dirty stayed false, rebuild: false).
    {
      thought: 'Follow-up turn.',
      text: 'Session stayed clean and reusable.',
    },
    // Exhaustion scenario (3 consecutive zero-output denials in read-only mode -> visible fallback text, never EMPTY_RESPONSE).
    {
      builtin: { name: 'write_file', kind: 'edit', rawInput: { Path: join(projectDir, 'ro.txt') }, abortOnReject: true },
    },
    {
      builtin: { name: 'write_file', kind: 'edit', rawInput: { Path: join(projectDir, 'ro.txt') }, abortOnReject: true },
    },
    {
      builtin: { name: 'write_file', kind: 'edit', rawInput: { Path: join(projectDir, 'ro.txt') }, abortOnReject: true },
    },
  ]

  const { adapter, prompts, lifecycle } = makeRuntime({
    config: { engineMode: 'native', nativeExcludedTools: ['write_file'] },
    plan,
  })

  // Part A: single out-of-workspace denial recovers in-place on the same ACP session.
  const turn1Msgs = [
    dshSysMsg(),
    runtimeCtxMsg('rc-ww', { cwd: projectDir, policy: 'workspace-write', workspaceRoot: projectDir }),
    user('u-1', 'Try writing /var/empty/blocked.txt'),
  ]
  const turn1 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-abort-recover',
    tools: [schema('todo_write')],
    messages: turn1Msgs,
  }))
  assert.equal(finishOf(turn1).reason.kind, 'stop')
  assert.match(reasoningOf(turn1), /write_file/)
  assert.equal(textOf(turn1), 'The built-in writer is disabled.')
  assert.equal(prompts().length, 2, 'initial prompt + 1 in-place tool refusal continuation')
  assert.equal(prompts()[0].session, prompts()[1].session, 'continuation stayed in the exact same ACP session')
  assert.match(prompts()[1].text, /\[HARNESS_TOOL_NOTICE\]/)
  assert.match(prompts()[1].text, /write_file/)
  assert.match(prompts()[1].text, /mcp_dsh_/)

  // Turn 2 continues incrementally with rebuild: false (session was NOT marked dirty or forgotten).
  const turn2Msgs = [
    ...turn1Msgs,
    assistantFrom('a-1', turn1),
    user('u-2', 'Continue normally'),
  ]
  const turn2 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-abort-recover',
    tools: [schema('todo_write')],
    messages: turn2Msgs,
  }))
  assert.equal(finishOf(turn2).reason.kind, 'stop')
  assert.equal(textOf(turn2), 'Session stayed clean and reusable.')
  assert.equal(prompts()[2].session, prompts()[0].session, 'Turn 2 reused the same ACP session')
  assert.doesNotMatch(prompts()[2].text, /<dsh_history>/)
  assert.equal(lifecycle().filter(e => e.op === 'new').length, 1)

  // Part B: stubborn denials exhausting the continuation cap still emit visible refusal text and never throw EMPTY_RESPONSE.
  const roChunks = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-abort-cap',
    tools: [schema('todo_write')],
    messages: [
      dshSysMsg(),
      runtimeCtxMsg('rc-ro', { cwd: projectDir, policy: 'read-only', workspaceRoot: projectDir }),
      user('u-ro', 'Write ro.txt anyway'),
    ],
  }))
  assert.equal(finishOf(roChunks).reason.kind, 'stop')
  assert.match(textOf(roChunks), /Built-in tool disabled: write_file/)
  assert.equal(prompts().length, 6)
  assert.deepEqual(callsOf(roChunks), [])
})

test('changing engineMode or promptCloak mid-turn ends the in-flight step with TRANSPORT instead of hanging', { timeout: 20_000 }, async () => {
  const { adapter, runtime } = makeRuntime({ config: { engineMode: 'bridge' } })
  const reqFor = (sessionId, text) => ({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId,
    messages: [dshSysMsg(), user(`u-${sessionId}`, text)],
  })
  const waitActiveTurn = async () => {
    const deadline = Date.now() + 5_000
    while (runtime.status().activeTurns !== 1) {
      if (Date.now() >= deadline) throw new Error('timed out waiting for activeTurn === 1')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  // 1. Toggling promptCloak mid-turn terminates the waiting stream promptly with TRANSPORT.
  const startedCloak = Date.now()
  const runCloak = collect(adapter.stream(reqFor('S-midturn-1', 'SLEEP 15000')))
  await waitActiveTurn()
  runtime.configure({ promptCloak: false })
  await assert.rejects(
    runCloak,
    error => error?.code === 'TRANSPORT' && /prompt cloaking changed/.test(error.message),
  )
  assert.ok(Date.now() - startedCloak < 8_000, 'promptCloak toggle should abort in-flight turn immediately')

  // 2. Switching engineMode mid-turn terminates the waiting stream promptly with TRANSPORT and recovers on the next step.
  const startedEngine = Date.now()
  const runEngine = collect(adapter.stream(reqFor('S-midturn-2', 'SLEEP 15000')))
  await waitActiveTurn()
  runtime.configure({ engineMode: 'native' })
  await assert.rejects(
    runEngine,
    error => error?.code === 'TRANSPORT' && /engine mode changed/.test(error.message),
  )
  assert.ok(Date.now() - startedEngine < 8_000, 'engineMode switch should abort in-flight turn immediately')

  const recovered = await collect(adapter.stream(reqFor('S-midturn-2', 'hello after switch')))
  assert.equal(finishOf(recovered).reason.kind, 'stop')
})

test('native accounts receive DSH agent guidance without a HOME override', async () => {
  const projectDir = makeTempDir('agy-native-home-')
  const isolatedAccountHome = makeTempDir('agy-isolated-acc-')
  const isolated = makeRuntime({
    config: {
      engineMode: 'native',
      promptCloak: false,
      accounts: [{
        id: 'pool-acc', displayName: '', home: isolatedAccountHome, enabled: true, env: {},
        contextWindow: 0, system: false, visibleModels: [], priority: 1, weight: 1,
      }],
    },
  })
  const isoRes = await collect(isolated.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-iso-home',
    messages: [dshSysMsg(), runtimeCtxMsg('rc-iso', { cwd: projectDir, policy: 'danger-full-access' }), user('u1', 'hi')],
  }))
  assert.equal(finishOf(isoRes).reason.kind, 'stop')
  const isoSys = isolated.prompts()[0].system
  assert.ok(!isoSys.includes(`\`${homedir()}\``))
  assert.doesNotMatch(isoSys, /HOME=|isolated account cache directory/)
  assert.match(isoSys, /mcp_dsh_wait_agent/)
  assert.match(isoSys, /mcp_dsh_subagent/)

  const sysRun = makeRuntime({ config: { engineMode: 'native', promptCloak: false } })
  const sysRes = await collect(sysRun.adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-argon',
    sessionId: 'S-sys-home',
    messages: [dshSysMsg(), runtimeCtxMsg('rc-sys', { cwd: projectDir, policy: 'danger-full-access' }), user('u1', 'hi')],
  }))
  assert.equal(finishOf(sysRes).reason.kind, 'stop')
  const sysPrompt = sysRun.prompts()[0].system
  assert.doesNotMatch(sysPrompt, /HOME=|isolated account cache directory/)
  assert.match(sysPrompt, /mcp_dsh_wait_agent/)
  assert.match(sysPrompt, /mcp_dsh_subagent/)
})

test('a native reviewer can run beside a parked command with its own system instructions and no MCP tools', async () => {
  const { adapter, prompts, mcps, runtime } = makeRuntime({
    config: { nativeExcludedTools: NATIVE_TOOL_NAMES },
    plan: [
      { tool: { name: 'bash', args: { command: 'pwd' } } },
      { text: '{"decision":"deny","risk":"high","reason":"test rejection"}' },
    ],
  })
  const base = { provider: 'antigravity', model: 'gemini-4-argon' }
  const request = { ...base, sessionId: 'review-me', messages: [user('u1', 'Show the current directory.')], tools: [schema('bash')] }
  const pending = await collect(adapter.stream(request))
  const [call] = callsOf(pending)
  assert.equal(call.name, 'bash')
  const system = 'Review the proposed operation and return a JSON verdict only.'
  const verdict = await collect(adapter.stream({
    ...base, system, messages: [{ role: 'user', content: [{ type: 'text', text: 'Review pwd' }] }],
  }))
  assert.equal(JSON.parse(textOf(verdict)).decision, 'deny')
  assert.equal(prompts()[1].system, system)
  assert.equal(prompts()[1].text, 'Review pwd')
  assert.deepEqual(prompts()[1].tools, [])
  assert.equal(mcps()[1].url, undefined)
  assert.notEqual(prompts()[0].session, prompts()[1].session)
  assert.equal(runtime.status().activeTurns, 1)
  const result = await collect(adapter.stream({
    ...request, messages: [...request.messages, assistantFrom('a1', pending),
      { ...toolMsg('t1', call.id, 'ACCESS_REVIEW_DENIED'), isError: true }],
  }))
  assert.match(textOf(result), /ACCESS_REVIEW_DENIED/)
  assert.deepEqual(callsOf(result), [])
})

test('only a provider taking over this native tool result releases its parked ACP prompt', async () => {
  const { runtime, adapter } = makeRuntime({ config: { maxLiveSessions: 1, nativeExcludedTools: ['run_command'] } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'switch', tools: [schema('bash')] }
  const input = user('u1', 'CALL bash {"command":"pwd"}')
  const pending = await collect(adapter.stream({ ...base, messages: [input] }))
  const [call] = callsOf(pending)
  const messages = [input, assistantFrom('a', pending), toolMsg('t', call.id, '/project')]
  const other = { provider: 'other', sessionId: base.sessionId, messages }
  for (const irrelevant of [
    { ...other, sessionId: 'unrelated' },
    { ...other, purpose: 'summary' },
    { ...other, provider: base.provider },
    { ...other, messages: [input] },
  ]) {
    runtime.releaseOnHandoff(irrelevant)
    assert.equal(runtime.status().activeTurns, 1)
  }
  runtime.releaseOnHandoff(other)
  assert.equal(runtime.status().activeTurns, 0)
  const next = await collect(adapter.stream({ ...base, sessionId: 'another', messages: [user('u2', 'Hello')] }))
  assert.equal(finishOf(next).reason.kind, 'stop')
})

test('native never reloads pre-fork bindings even when the transcript and cwd match', async () => {
  const first = makeRuntime({ config: { nativeExcludedTools: NATIVE_TOOL_NAMES } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'legacy', tools: [schema('read')] }
  const input = user('u1', 'Original message')
  const output = await collect(first.adapter.stream({ ...base, messages: [input] }))
  await first.runtime.dispose()
  const file = join(first.home, 'session-index.json')
  const index = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(index.legacy.nativeAgent, 'dsh-native')
  delete index.legacy.nativeAgent
  index.legacy.advertisedTools = []
  writeFileSync(file, JSON.stringify(index))
  const second = makeRuntime({ config: { home: first.home, nativeExcludedTools: NATIVE_TOOL_NAMES } })
  await collect(second.adapter.stream({ ...base, messages: [input, assistantFrom('a1', output), user('u2', 'Continue')] }))
  assert.equal(second.mcps()[0].op, 'new')
  assert.ok(second.prompts()[0].tools.includes('read'))
  assert.match(second.prompts()[0].text, /<dsh_history>[\s\S]*Original message/)
})

test('isolated ACP denies local operations even without an ACP prompt, without changing user CLI permissions', () => {
  const home = makeTempDir('agy-acp-policy-')
  const userHome = makeTempDir('agy-user-policy-')
  const cliFile = join(userHome, '.gemini', 'antigravity-cli', 'settings.json')
  const acpFile = join(home, 'agy', 'settings.json')
  const permissions = { allow: ['command(git)'], deny: ['mcp(foreign/*)'], ask: ['mcp(dsh/*)'] }
  for (const file of [cliFile, acpFile]) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ permissions }))
  }
  prepareHome(home, userHome, 'native', [])
  prepareHome(home, userHome, 'native', [])
  const read = file => JSON.parse(readFileSync(file, 'utf8')).permissions
  assert.deepEqual(read(cliFile), permissions)
  assert.deepEqual(read(acpFile), {
    ...permissions,
    deny: [...permissions.deny, 'read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'],
  })
})

test('all four native prompt channels reach the ACP client and reports have no executable tools', async () => {
  const { adapter, runtime, home, prompts, mcps } = makeRuntime({ env: { FAKE_AGY_PROBE_CONTEXT: '1' } })
  const route = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'main-with-reports' }
  const marker = 'host-header-' + '上下文'.repeat(3900) + '-end-header'
  const sys = dshSysMsg()
  sys.content[0].text = marker
  const main = { ...route, tools: [schema('skill')] }
  const initial = [sys, agentsMdMsg('rules', 'Project rules'), user('u1', 'start the task')]
  const sessions = new Set()
  for (const mode of [false, true, 'user', 'tool', false]) {
    assert.equal(current(Config({ nativeAppendSystem: mode }).nativeAppendSystem), mode)
    runtime.configure({ nativeAppendSystem: mode })
    assert.equal(runtime.status().nativeAppendSystem, mode)
    const first = await collect(adapter.stream({ ...main, messages: initial }))
    const prompt = prompts().at(-1)
    assert.ok(!sessions.has(prompt.session))
    sessions.add(prompt.session)
    const afterFirst = [...initial, assistantFrom('a1', first)]
    await collect(adapter.stream({ ...route, purpose: 'timeline-report', tools: [schema('must_not_expose')], messages: [...afterFirst, user('report', 'Write a Timeline report.')] }))
    const report = prompts().at(-1)
    for (const request of [prompt, report]) {
      assert.equal(request.system.includes(marker), mode === true)
      assert.equal(request.text.includes(marker), mode === 'user')
      assert.equal(!!request.context?.includes(marker), mode === 'tool')
    }
    assert.ok(report.text.includes('Write a Timeline report.'))
    assert.ok(report.text.includes('start the task'))
    assert.match(prompt.system, /Project rules/)
    if (mode !== true) {
      assert.equal(report.system, '')
      assert.match(report.text, /Project rules/)
    }
    if (mode === 'tool') {
      assert.equal(report.tools.length, 1)
      assert.match(report.tools[0], /^dsh_context_/)
      assert.deepEqual(report.eager, report.tools)
    } else {
      assert.deepEqual(report.tools, [])
      assert.equal(mcps().at(-1).url, undefined)
    }
    const index = readFileSync(join(home, 'session-index.json'), 'utf8')
    assert.ok(index.includes('main-with-reports'), 'finishing a timeline report must not forget the main binding')
    assert.ok(!index.includes(marker))
    await collect(adapter.stream({ ...main, messages: [...afterFirst, user('u2', 'continue the task')] }))
    const next = prompts().at(-1)
    assert.equal(next.session, prompt.session)
    assert.ok(!next.text.includes(marker), 'no duplicate user prefix on an incremental turn')
  }
  assert.throws(() => runtime.configure({ nativeAppendSystem: 'bad' }), /nativeAppendSystem/)
})

test('a timeline report can evict the main session without losing its binding or duplicating user context', async () => {
  for (const mode of ['user', 'tool']) {
    const { adapter, prompts, mcps } = makeRuntime({ config: { nativeAppendSystem: mode, maxLiveSessions: 1 } })
    const route = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'timeline-resume' }
    const main = { ...route, tools: [schema('skill')] }
    const messages = [dshSysMsg(), user('u1', 'First question')]
    const answer = await collect(adapter.stream({ ...main, messages }))
    const live = prompts()[0].session
    messages.push(assistantFrom('a1', answer))
    await collect(adapter.stream({ ...route, purpose: 'timeline-report', messages: [...messages, user('q', 'Summarize')] }))
    messages.push(user('u2', 'Next question'))
    const next = await collect(adapter.stream({ ...main, messages }))
    assert.equal(mcps().at(-1).op, 'load')
    assert.equal(prompts().at(-1).session, live)
    assert.equal(prompts().at(-1).text, 'Next question')
    assert.equal(prompts().at(-1).context, prompts()[0].context)
    const changed = dshSysMsg()
    changed.content[0].text = 'Revised host context'
    messages[0] = changed
    messages.push(assistantFrom('a2', next), user('u3', 'Another question'))
    await collect(adapter.stream({ ...main, messages }))
    const updated = prompts().at(-1)
    assert.notEqual(updated.session, live)
    assert.equal(mcps().at(-1).op, 'new')
    assert.match(mode === 'user' ? updated.text : updated.context, /Revised host context/)
    assert.doesNotMatch(JSON.stringify(updated), /powered by DeepSeek Harness/)
  }
})

test('agy 1.6.4 applies the same official threshold to native and tool-free reviewer processes', async () => {
  const launches = []
  const { adapter, runtime, home, argvs } = makeRuntime({
    config: { contextWindow: 750000, autoPatch: true },
    host: { runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.4' : '{}', stderr: '' }) },
    onSpawnEnv: env => launches.push(env.AGY_CLI_AUTO_COMPACT_OVERRIDE),
  })
  const route = { provider: 'antigravity', model: 'gemini-4-argon' }
  await collect(adapter.stream({ ...route, sessionId: 'main', messages: [user('u', 'hello')] }))
  await collect(adapter.stream({ ...route, system: 'Review this tool.', messages: [user('r', 'check')] }))
  assert.equal(runtime.status().unlock.status, 'official')
  assert.deepEqual(argvs().map(argv => argv[argv.indexOf('--agent') + 1]), ['dsh-native', 'dsh-native-review'])
  assert.deepEqual(launches, ['750000', '750000'])
  assert.equal(JSON.parse(readFileSync(join(home, 'agy', 'settings.json'), 'utf8')).contextWindow, '')
  assert.equal(JSON.parse(readFileSync(join(home, 'antigravity-cli', 'settings.json'), 'utf8')).contextWindow, '512K')
})

test('native exclusion settings replace overlapping tools, retain DSH search, and isolate auxiliary prompts', async () => {
  const approvals = []
  const { adapter, runtime, home, prompts, argvs, mcps } = makeRuntime({
    host: { approveNative: async (session, name, details, signal) => {
      approvals.push({ session, name, args: JSON.parse(details).rawInput, aborted: signal.aborted })
      return name === 'read_file'
    } },
  })
  const defaults = runtime.status()
  assert.deepEqual(defaults.nativeExcludedTools, [])
  assert.deepEqual(defaults.nativeToolOptions.map(t => t.name), NATIVE_TOOL_NAMES)
  assert.deepEqual(current(Config({}).nativeExcludedTools), defaults.nativeExcludedTools)
  assert.equal(defaults.nativeAppendSystem, false)
  assert.equal(current(Config({}).nativeAppendSystem), false)
  const tools = ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'fetch', 'search', 'web_search', 'todo_write'].map(name => schema(name))
  tools.find(t => t.name === 'search').parameters.properties = { queries: { type: 'array' } }
  tools.find(t => t.name === 'fetch').parameters.properties = { urls: { type: 'array' } }
  const request = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'profile', tools }
  const send = text => collect(adapter.stream({ ...request, messages: [dshSysMsg(), user('u1', text)] }))
  const retained = ['read_file', 'run_command']
  const exclusions = NATIVE_TOOL_NAMES.filter(name => !retained.includes(name))
  runtime.configure({ nativeAppendSystem: true, nativeExcludedTools: exclusions })
  const nativePath = join(home, 'config', 'plugins', 'dsh-native', 'agents')
  const readAgent = name => readFileSync(join(nativePath, name + '.md'), 'utf8')
  const permissions = () => JSON.parse(readFileSync(join(home, 'agy', 'settings.json'), 'utf8')).permissions
  const directives = [
    { name: 'read_file', kind: 'read', rawInput: { Path: 'sample' } },
    { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'pwd' } },
    { name: 'search_web', rawInput: { query: 'news' } },
    { name: 'generate_image', rawInput: { prompt: 'sky' } },
  ].map(spec => 'BUILTIN ' + JSON.stringify(spec)).join('\n')
  const first = await send(directives)
  assert.match(textOf(first), /BUILTIN\(read_file\)=ALLOWED:allow/)
  for (const name of ['run_command', 'search_web', 'generate_image']) assert.ok(textOf(first).includes('BUILTIN(' + name + ')=PERMISSION_REJECTED'))
  assert.deepEqual(approvals, [
    { session: 'profile', name: 'read_file', args: { Path: 'sample' }, aborted: false },
    { session: 'profile', name: 'run_command', args: { CommandLine: 'pwd' }, aborted: false },
  ])
  const list = JSON.parse(readAgent('dsh-native').match(/^tools: (.*)$/m)[1])
  assert.deepEqual(new Set(list), new Set(retained))
  assert.deepEqual(permissions().ask, ['read_file(*)', 'command(*)'])
  assert.ok(permissions().deny.includes('write_file(*)'))
  assert.deepEqual(prompts()[0].tools, ['write', 'edit', 'glob', 'grep', 'fetch', 'search', 'web_search', 'todo_write', 'dsh_await_result', 'dsh_call_tool'])
  assert.match(prompts()[0].system, /powered by DeepSeek Harness/)
  assert.match(prompts()[0].system, /prefer .mcp_dsh_search./)
  assert.match(prompts()[0].system, /prefer .mcp_dsh_fetch./)

  await collect(adapter.stream({
    provider: request.provider, model: request.model, system: 'Review this tool.',
    messages: [user('review', 'Check the proposed operation.')],
  }))
  assert.equal(argvs()[1][argvs()[1].indexOf('--agent') + 1], 'dsh-native-review')
  assert.match(readAgent('dsh-native-review'), /^tools: \[\]$/m)
  assert.equal(prompts()[1].system, 'Review this tool.')
  assert.deepEqual(prompts()[1].tools, [])
  assert.equal(mcps()[1].url, undefined)

  runtime.configure({ nativeAppendSystem: false })
  await send('Next turn without the prompt')
  assert.equal(argvs().length, 2)
  assert.doesNotMatch(prompts()[2].system, /powered by DeepSeek Harness/)
  assert.match(prompts()[2].system, /prefer .mcp_dsh_search./)
  runtime.configure({ nativeExcludedTools: NATIVE_TOOL_NAMES })
  await send('Restore DSH defaults')
  assert.equal(argvs().length, 3)
  assert.match(readAgent('dsh-native'), /^tools: \[\]$/m)
  assert.ok(permissions().deny.includes('command(*)'))
  assert.ok(!permissions().ask?.length)
  assert.ok(prompts()[3].tools.includes('read') && prompts()[3].tools.includes('bash'))
})

test('legacy resource exclusions do not invalidate saved settings or reset other exclusions', () => {
  const retired = ['list_resources', 'read_resource']
  const saved = Config({ nativeExcludedTools: [...retired, 'search_web', 'run_command'] })
  const { runtime } = makeRuntime({ config: { nativeExcludedTools: saved.nativeExcludedTools } })
  assert.deepEqual(runtime.status().nativeExcludedTools, ['search_web', 'run_command'])
  assert.ok(runtime.status().nativeToolOptions.every(tool => !retired.includes(tool.name)))
  const all = Config({ nativeExcludedTools: [...NATIVE_TOOL_NAMES, ...retired] })
  const disabled = makeRuntime({ config: { nativeExcludedTools: all.nativeExcludedTools } })
  assert.deepEqual(disabled.runtime.status().nativeExcludedTools, NATIVE_TOOL_NAMES)
  assert.throws(() => runtime.configure({ nativeExcludedTools: ['list_resource'] }), /nativeExcludedTools/)
})

test('native upgrade rewrites stale agent tools and hooks, replays history and routes MCP resources through DSH', async () => {
  const names = ['list_mcp_resources', 'read_mcp_resource']
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'resources', tools: names.map(name => schema(name)) }
  const input = user('u1', 'Previous work')
  const first = makeRuntime()
  const previous = await collect(first.adapter.stream({ ...base, messages: [input] }))
  await first.runtime.dispose()

  // Recreate the 0.8.0 allowlist and persisted binding in the same account home.
  const plugin = join(first.home, 'config', 'plugins', 'dsh-native')
  const agent = join(plugin, 'agents', 'dsh-native.md')
  const hooks = join(plugin, 'hooks.json')
  const stale = NATIVE_TOOL_NAMES.flatMap(name => name === 'generate_image' ? ['list_resources', 'read_resource', name] : [name])
  writeFileSync(agent, readFileSync(agent, 'utf8').replace(/^tools: .*$/m, 'tools: ' + JSON.stringify(stale)))
  writeFileSync(hooks, readFileSync(hooks, 'utf8').replaceAll('generate_image', 'list_resources|read_resource|generate_image'))
  const file = join(first.home, 'session-index.json')
  const index = JSON.parse(readFileSync(file, 'utf8'))
  index.resources.nativeAgent = ['dsh-native', 'review-v1', ...stale].join(':')
  index.resources.advertisedTools = []
  writeFileSync(file, JSON.stringify(index))

  const next = makeRuntime({ config: { home: first.home } })
  const messages = [input, assistantFrom('a1', previous), user('u2', 'PCALL list_mcp_resources {} ;; read_mcp_resource {"uri":"demo://readme"}')]
  const step = await collect(next.adapter.stream({ ...base, messages }))
  for (const path of [agent, hooks]) assert.doesNotMatch(readFileSync(path, 'utf8'), /list_resources|read_resource/)
  assert.equal(next.mcps()[0].op, 'new')
  assert.match(next.prompts()[0].text, /<dsh_history>[\s\S]*Previous work/)
  assert.ok(names.every(name => next.prompts()[0].tools.includes(name)))
  const calls = callsOf(step)
  assert.deepEqual(calls.map(call => call.name).sort(), names)
  messages.push(assistantFrom('a2', step), ...calls.map(call => toolMsg('t-' + call.id, call.id, 'ok')))
  const done = await collect(next.adapter.stream({ ...base, messages }))
  for (const name of names) assert.ok(textOf(done).includes(`RESULT(${name})=ok`))
  assert.equal(next.prompts().length, 1)
})

test('switching native tools invalidates persisted ACP tools and restores the DSH equivalents on disk resume', async () => {
  const first = makeRuntime()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'resume-tools', tools: [schema('read'), schema('edit')] }
  const input = user('u1', 'Initial')
  const result = await collect(first.adapter.stream({ ...base, messages: [input] }))
  assert.ok(!first.prompts()[0].tools.includes('edit'))
  await first.runtime.dispose()
  const second = makeRuntime({ config: { home: first.home, nativeExcludedTools: ['edit_file'] } })
  await collect(second.adapter.stream({ ...base, messages: [input, assistantFrom('a1', result), user('u2', 'Continue')] }))
  assert.equal(second.mcps()[0].op, 'new')
  assert.ok(second.prompts()[0].tools.includes('edit'))
  assert.match(second.prompts()[0].text, /<dsh_history>[\s\S]*Initial/)
})

test('bridge ignores native settings, even when changed between two requests', async () => {
  const { runtime, adapter, prompts, argvs } = makeRuntime({ config: { engineMode: 'bridge', nativeExcludedTools: [] } })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'bridge-options', tools: [schema('read'), schema('bash')] }
  const messages = [dshSysMsg(), user('u1', 'First')]
  const result = await collect(adapter.stream({ ...base, messages }))
  runtime.configure({ nativeAppendSystem: true, nativeExcludedTools: ['search_web'] })
  await collect(adapter.stream({ ...base, messages: [...messages, assistantFrom('a1', result), user('u2', 'Next')] }))
  assert.equal(argvs().length, 1)
  assert.equal(prompts()[0].session, prompts()[1].session)
  assert.ok(prompts()[0].tools.includes('read') && prompts()[0].tools.includes('bash'))
})

test('switching native permissions migrates the complete 0.5.0 block while preserving independent deny rules', () => {
  const home = makeTempDir('agy-auth-migration-')
  const file = join(home, 'agy', 'settings.json')
  const independent = ['mcp(foreign/*)', 'command(sudo)']
  const legacy = ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)']
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ permissions: { deny: [...independent, ...legacy] } }))
  prepareHome(home, home, 'native', ['run_command'])
  const read = () => JSON.parse(readFileSync(file)).permissions
  assert.deepEqual(read().ask, ['command(*)'])
  assert.deepEqual(read().deny, [...independent, ...legacy.filter(v => v !== 'command(*)')])
  prepareHome(home, home, 'bridge')
  assert.deepEqual(read().deny, [...independent, ...legacy])
  assert.ok(!read().ask?.length)

  const other = makeTempDir('agy-auth-managed-')
  const second = join(other, 'agy', 'settings.json')
  mkdirSync(dirname(second), { recursive: true })
  writeFileSync(second, JSON.stringify({ permissions: { deny: ['command(*)'] } }))
  prepareHome(other, other, 'native', [])
  prepareHome(other, other, 'native', ['run_command'])
  assert.ok(JSON.parse(readFileSync(second)).permissions.deny.includes('command(*)'))
})

test('native defaults ask DSH for every selected built-in and keep the hook inside the isolated plugin', () => {
  const home = makeTempDir('agy-hook-default-')
  const plugin = join(home, 'config/plugins/dsh-native')
  const hooks = join(plugin, 'hooks.json')
  const userHooks = join(home, 'config/hooks.json')
  mkdirSync(dirname(userHooks), { recursive: true })
  writeFileSync(userHooks, '{"other":{}}')
  prepareHome(home, home)
  const read = () => JSON.parse(readFileSync(hooks, 'utf8'))['dsh-native-tools']
  const pre = read().PreToolUse[0]
  const post = read().PostToolUse[0]
  const agent = readFileSync(join(plugin, 'agents/dsh-native.md'), 'utf8')
  assert.deepEqual(JSON.parse(agent.match(/^tools: (.*)$/m)[1]), NATIVE_TOOL_NAMES)
  for (const name of NATIVE_TOOL_NAMES) {
    assert.match(name, new RegExp(pre.matcher))
    assert.match(name, new RegExp(post.matcher))
  }
  for (const name of ['mcp_dsh_search', 'call_mcp_tool', 'other_run_command']) assert.doesNotMatch(name, new RegExp(pre.matcher))
  assert.deepEqual(JSON.parse(execSync(pre.hooks[0].command, { cwd: plugin })), { decision: 'force_ask' })
  const rules = JSON.parse(readFileSync(join(home, 'agy/settings.json'), 'utf8')).permissions
  assert.deepEqual(rules.ask, ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)'])
  assert.deepEqual(rules.deny, ['unsandboxed(*)', 'execute_url(*)'])
  prepareHome(home, home, 'native', ['read_file'])
  assert.doesNotMatch('search_web', new RegExp(read().PreToolUse[0].matcher))
  prepareHome(home, home, 'native', [])
  assert.ok(!existsSync(hooks))
  prepareHome(home, home, 'bridge')
  assert.equal(readFileSync(userHooks, 'utf8'), '{"other":{}}')
})

test('native approval, PostToolUse and ACP results reach DSH as history, with no second execution', async () => {
  const seen = []
  const notices = []
  const { adapter, prompts, runtime } = makeRuntime({
    env: { FAKE_AGY_TEST_HOOK: '1' },
    host: {
      approveNative: async (session, name, details) => {
        seen.push({ session, name, args: JSON.parse(details).rawInput })
        return name !== 'write_file'
      },
      recordNativeTrace: (session, signal, record) => {
        assert.equal(session, 'native-history')
        notices.push(nativeTraceMessage(record))
        return true
      },
    },
    plan: [{
      builtins: [
        { name: 'read_file', rawInput: { Path: 'main.ts' }, hookResult: 'only-in-post', mismatches: true },
        { name: 'run_command', rawInput: { CommandLine: 'npm test' }, hookResult: 'mock-results', acpResult: 'mock-results' },
        { name: 'search_web', rawInput: { query: 'release notes' }, acpResult: 'only-in-acp' },
        { name: 'write_file', rawInput: { Path: 'notes.txt' }, hookResult: 'DENIED_MATCH' },
      ],
      text: 'The operation finished.',
    }, { text: 'Continuing.' }],
  })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'native-history',
    tools: ['read', 'write', 'bash', 'edit', 'todo_write'].map(x => schema(x)) }
  assert.deepEqual(runtime.status().nativeExcludedTools, [])
  const input = user('u1', 'Inspect the code.')
  const out = await collect(adapter.stream({ ...base, messages: [input] }))
  assert.equal(finishOf(out).reason.kind, 'stop')
  assert.deepEqual(callsOf(out), [])
  assert.deepEqual(seen.map(t => t.name), ['read_file', 'run_command', 'search_web', 'write_file'])
  assert.ok(seen.every(t => t.session === base.sessionId))
  assert.ok(!prompts()[0].tools.includes('bash'))
  assert.match(prompts()[0].system, /Prefer the enabled Antigravity built-ins/)
  const assembler = new BlockAssembler()
  for (const chunk of out) assembler.push(chunk)
  const message = assembler.message({ provider: base.provider, model: base.model })
  assert.equal(textOf(out), 'The operation finished.')
  assert.equal(reasoningOf(out), '')
  assert.equal(notices.length, 4)
  assert.deepEqual(notices.map(n => n.source.position), [0, 1, 2, 3].map(order => ({ block: 0, offset: 0, order })))
  const history = notices.map(n => n.content[0].text).join('\n')
  for (const text of ['main.ts', 'only-in-post', 'npm test', 'only-in-acp', 'mock-results', 'notes.txt']) {
    assert.ok(history.includes(text), text)
  }
  assert.equal(history.split('mock-results').length, 2)
  assert.equal(history.split('approval: approved').length, 4)
  assert.match(history, /approval: denied/)
  assert.doesNotMatch(history, /DENIED_MATCH|WRONG_SESSION|WRONG_CALL|WRONG_TOOL|NOT_FOR_TRACE/)
  assert.equal(prompts().length, 1)
  const next = await collect(adapter.stream({ ...base, messages: [input, ...notices, message, user('u2', 'Continue.')] }))
  assert.equal(textOf(next), 'Continuing.')
  assert.equal(prompts()[1].session, prompts()[0].session)
  assert.equal(prompts()[1].text, 'Continue.')
})
