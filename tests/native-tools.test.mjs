import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Config, current } from '../lib/config.js'
import { NATIVE_TOOL_NAMES, parseNativeExclusions, selectDshTools } from '../lib/native-tools.js'

const deprecated = ['read_url_content', 'list_dir', 'find_by_name', 'grep_search']

test('retired agy tools are accepted in saved exclusions but never offered to the agent', () => {
  for (const name of deprecated) assert.ok(!NATIVE_TOOL_NAMES.includes(name), name)
  const saved = Config({ nativeExcludedTools: [...deprecated, 'search_web', 'run_command'] })
  assert.deepEqual(parseNativeExclusions(current(saved.nativeExcludedTools)), ['search_web', 'run_command'])
  assert.throws(() => parseNativeExclusions([...deprecated, 'run_comand']), /nativeExcludedTools/)
})

test('native mode keeps DSH file and web searches even with a stale agy allowlist', () => {
  const tools = ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'search', 'fetch'].map(name => ({ name }))
  for (const native of [NATIVE_TOOL_NAMES, [...NATIVE_TOOL_NAMES, ...deprecated]]) {
    assert.deepEqual(selectDshTools(tools, native).map(t => t.name), ['glob', 'grep', 'search', 'fetch'])
  }
})
