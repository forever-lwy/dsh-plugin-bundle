import { test } from 'node:test'
import assert from 'node:assert/strict'
import { projectFilesToText } from '@deepseek-ai/dsh-llm'
import { mountBridge, planPrompt } from '../lib/acp-session.js'
import { inputPrompt, nativeSearchGuidance, prepareNativeRequest, renderTranscript, replayPrompt, splitSystem } from '../lib/history.js'
import { resolveActiveToolSchemas, toBridgeTools } from '../lib/tool-bridge.js'
import { digest } from '../lib/util.js'

const message = (id, role, text, kind) => ({ id, role, content: [{ type: 'text', text }], source: { kind } })
const system = (id, text) => message(id, 'system', text, 'system-prompt')
const user = (id, text) => message(id, 'user', text, 'user')
const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'chat' }

test('both session prompts protect read-only attachments across initial, incremental and replayed DSH input', async () => {
  const file = { name: '项目 演示.pptx', bytes: 42, attachmentId: `sha256:${'a'.repeat(64)}` }
  const path = `/home/node/.dsh/attachments/v1/files/aa/${file.attachmentId.slice(7)}/${file.name}`
  const upload = user('upload', '修改第三页')
  upload.content.push({ type: 'file', attachment: file })
  const [projected] = projectFilesToText([upload], () => path)
  const handle = projected.content[1].text
  assert.match(handle, /verbatim read-only copy/)
  assert.ok(handle.includes(path))
  const noImage = async () => assert.fail('a document is not an image')
  for (const engineMode of ['native', 'bridge']) {
    const prepare = messages => {
      const request = { ...base, messages }
      if (engineMode === 'bridge') return splitSystem(request, true)
      const native = prepareNativeRequest(request)
      return { system: native.rulesText, messages: native.messages }
    }
    const conv = { purpose: 'main', dshSessionId: base.sessionId, advertisedTools: [] }
    const mount = system => mountBridge(conv, {
      engineMode, system, promptCloak: engineMode === 'bridge', bridgeUrl: 'http://localhost', registerTenant() {},
    }).systemAppend
    const first = prepare([projected])
    const instructions = mount(first.system)
    const plain = instructions.replaceAll('\u200b', '')
    assert.match(plain, /read-only originals.*Never overwrite, replace or `chmod`/)
    assert.match(plain, /save the result as a new file.*independent writable file.*copy only the bytes/)
    assert.match(plain, /`shutil\.copyfileobj`.*`xb`.*Avoid links.*`shutil\.copy2`/)
    assert.ok(!plain.includes(path))
    assert.equal((await replayPrompt([], first.messages, noImage))[1].text, handle)

    const intro = user('intro', '我稍后上传文件')
    const later = prepare([intro, projected])
    const live = planPrompt({ ...conv, sessionId: 'live', knownIds: [intro.id], systemHash: digest(prepare([intro]).system) },
      later.system, later.messages, base.provider)
    assert.equal(live.rebuild, false)
    assert.equal(mount(prepare([intro]).system), instructions)
    assert.equal((await inputPrompt(live.input, noImage))[1].text, handle)

    const replay = prepare([projected, message('a1', 'assistant', '已收到', 'model'), user('u2', '继续修改')])
    const plan = planPrompt(conv, replay.system, replay.messages, base.provider)
    assert.equal(plan.rebuild, true)
    assert.equal(mount(replay.system), instructions)
    const blocks = await replayPrompt(plan.history, plan.input, noImage)
    assert.ok(blocks[0].text.includes(handle))
    assert.equal(blocks.at(-1).text, '继续修改')
  }
})

test('native system prompt opt-in preserves the initial ACP prefix and forwards updates in order', async () => {
  const messages = [
    system('s1', 'Host identity.'),
    system('s2', 'search: prefer primary sources.'),
    message('rules', 'user', '<system-reminder>Keep edits small.</system-reminder>', 'agent-instructions'),
    message('cwd', 'user', 'Current working directory: "/project".\n\nCurrent DSH file policy: read-only.', 'runtime-context'),
    user('u1', 'Inspect the project.'),
  ]
  const request = { ...base, system: 'Request policy.', messages }
  const first = prepareNativeRequest(request, true)
  assert.equal(first.rulesText, 'Request policy.\n\nHost identity.\n\nsearch: prefer primary sources.\n\nKeep edits small.')
  assert.deepEqual(first.messages.map(m => m.id), ['cwd', 'u1'])
  const updated = {
    ...request,
    messages: [
      ...messages,
      message('a1', 'assistant', 'Project inspected.', 'model'),
      system('s3', 'New host instructions.'),
      user('u2', 'Continue.'),
    ],
  }
  const second = prepareNativeRequest(updated, true)
  assert.equal(second.rulesText, first.rulesText)
  assert.deepEqual(second.messages.map(m => m.id), ['cwd', 'u1', 'a1', 's3', 'u2'])
  const live = await inputPrompt(second.messages.slice(-2), async () => undefined)
  assert.equal(live.map(b => b.text).join(''), '<system_update>\nNew host instructions.\n</system_update>\n\nContinue.')
  assert.match(renderTranscript(second.messages), /Project inspected\.[\s\S]*<system_update>\nNew host instructions\.\n<\/system_update>[\s\S]*Continue\./)

  const disabled = prepareNativeRequest(updated)
  assert.equal(disabled.rulesText, 'Keep edits small.')
  assert.deepEqual(disabled.messages.map(m => m.id), ['cwd', 'u1', 'a1', 'u2'])
  assert.equal(disabled.sessionContext.cwd, '/project')
  assert.deepEqual(disabled.messages[0], first.messages[0])
  assert.equal(disabled.messages[0].content[0].text, 'Current DSH file policy: read-only.')
})

test('timeline reports follow Native prompt selection while standalone summaries and other tasks keep their own instructions', async () => {
  const prefix = [system('s1', 'Host system'), message('rules', 'user', 'Local rules', 'agent-instructions'),
    user('u1', 'Task'), message('a1', 'assistant', 'Done', 'model'), system('s2', 'Host revision')]
  const question = { role: 'user', content: [{ type: 'text', text: 'Write a Timeline report.' }] }
  const request = { ...base, system: 'Host prefix', purpose: 'timeline-report', messages: [...prefix, question] }
  const snapshot = structuredClone(request)
  for (const mode of [false, true, 'user', 'tool']) {
    const prepared = prepareNativeRequest(request, mode)
    const { rulesText, messages, delivery } = prepared
    const replay = await replayPrompt([], messages, async () => undefined, undefined, false,
      delivery?.channel === 'user' ? delivery.text : undefined)
    const text = replay.map(b => b.text).join('')
    if (mode === true) assert.match(rulesText, /Local rules/)
    else {
      assert.equal(rulesText, '')
      assert.match(text, /Local rules/)
    }
    assert.ok(text.endsWith('Write a Timeline report.'))
    assert.equal(rulesText.includes('Host system'), mode === true)
    assert.equal(text.includes('Host system'), mode === 'user')
    if (mode === false) assert.doesNotMatch(JSON.stringify(prepared), /Host (prefix|system|revision)/)
    if (mode === 'tool') {
      assert.equal(delivery.channel, 'tool')
      assert.equal(delivery.text, 'Host prefix\n\nHost system\n\nHost revision')
      assert.doesNotMatch(text, /Host/)
    }
    for (const purpose of ['timeline-report', 'review', 'title']) {
      const standalone = prepareNativeRequest({ ...base, purpose, messages: [question], system: 'Standalone format' }, mode)
      assert.equal(standalone.rulesText, 'Standalone format')
      assert.equal(standalone.delivery, undefined)
    }
  }
  assert.deepEqual(request, snapshot)
})

test('auxiliary instructions survive the native opt-out without attaching the conversation tool bridge', () => {
  const input = { role: 'user', content: [{ type: 'text', text: 'Review this command.' }] }
  const request = { system: 'Return a verdict.', messages: [system('s', 'Follow the review policy.'), input] }
  for (const options of [request, { ...base, ...request, purpose: 'review' }]) {
    const prepared = prepareNativeRequest(options, false)
    assert.equal(prepared.rulesText, 'Return a verdict.\n\nFollow the review policy.')
    assert.deepEqual(prepared.messages, [input])
    const mount = mountBridge(
      { purpose: options.purpose ?? 'main', dshSessionId: options.sessionId, advertisedTools: [] },
      { engineMode: 'native', system: prepared.rulesText, nativeTools: [] },
    )
    assert.equal(mount.systemAppend, prepared.rulesText)
    assert.deepEqual(mount.mcpServers, [])
  }
})

const schema = (name, fields = []) => ({
  name, description: `Tool ${name}`,
  parameters: { type: 'object', properties: Object.fromEntries(fields.map(field => [field, { type: 'string' }])) },
})
const web = [schema('web_search', ['queries']), schema('web_fetch', ['url'])]
const multisearch = [schema('search', ['queries', 'source_types', 'prefer_official']), schema('fetch', ['urls', 'keywords', 'services'])]

test('native web preferences are independent and only refer to available DSH search tools', () => {
  const tools = toBridgeTools([...web, ...multisearch])
  const both = nativeSearchGuidance(tools, [])
  assert.match(both, /prefer `mcp_dsh_search`/)
  assert.match(both, /prefer `mcp_dsh_fetch`/)
  assert.doesNotMatch(both, /mcp_dsh_web_/)
  assert.equal(nativeSearchGuidance(tools, ['read_url_content']), both)
  const onlyFetch = nativeSearchGuidance(tools, ['search_web'])
  assert.match(onlyFetch, /mcp_dsh_fetch/)
  assert.doesNotMatch(onlyFetch, /mcp_dsh_search/)
  assert.equal(nativeSearchGuidance(tools, ['search_web', 'read_url_content']), onlyFetch)
  assert.equal(nativeSearchGuidance([], []), '')
  const fallback = nativeSearchGuidance(toBridgeTools(web), [])
  assert.match(fallback, /mcp_dsh_web_search/)
  assert.match(fallback, /mcp_dsh_web_fetch.*`url`/)
  assert.doesNotMatch(fallback, /`urls`/)
})

test('renamed multisearch tools are selected by their schemas after activation, and dropped on removal', () => {
  const schemas = [
    ...web,
    { ...multisearch[0], name: 'lookup', deferLoading: true, description: 'Search. '.repeat(400) },
    { ...multisearch[1], name: 'read_pages', deferLoading: true, description: 'Read. '.repeat(400) },
  ]
  const change = type => ({ role: 'developer', content: ['lookup', 'read_pages'].map(toolName => ({ type, toolName })) })
  const add = change('tool-addition')
  const active = messages => toBridgeTools(resolveActiveToolSchemas(schemas, messages))
  assert.doesNotMatch(nativeSearchGuidance(active([]), []), /lookup|read_pages/)
  const advertisedTools = active([add])
  const { systemAppend } = mountBridge(
    { purpose: 'main', dshSessionId: 'chat', advertisedTools },
    {
      engineMode: 'native', system: 'Workspace rules.', toolContracts: '', bridgeUrl: 'http://localhost',
      nativeTools: ['read_file', 'generate_image'], registerTenant() {},
    },
  )
  assert.match(systemAppend, /`read_file`.*`generate_image`/)
  assert.doesNotMatch(systemAppend, /Only use tools offered by DSH|search_web/)
  assert.match(systemAppend, /prefer `mcp_dsh_lookup`/)
  assert.match(systemAppend, /prefer `mcp_dsh_read_pages`/)
  assert.match(systemAppend, /Workspace rules\./)
  assert.equal(nativeSearchGuidance(active([add, change('tool-removal')]), []), nativeSearchGuidance(active([]), []))
})
