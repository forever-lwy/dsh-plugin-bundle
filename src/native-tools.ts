import type { ToolSchema } from '@deepseek-ai/dsh-llm'

/**
 * agy's custom agents take an allowlist. Only spellings supported by the CLI
 * belong here (the SDK and older versions use different file tool names).
 * Keep third-party DSH tools available even when a web built-in is enabled.
 */
export const NATIVE_TOOL_OPTIONS: readonly { name: string; label: string; replacement?: string }[] = [
  { name: 'search_web', label: '网页搜索', replacement: '多源搜索（search）' },
  { name: 'read_url_content', label: '读取网页', replacement: '多源搜索（fetch）' },
  { name: 'read_file', label: '读取文件', replacement: 'read' },
  { name: 'write_file', label: '写入文件', replacement: 'write' },
  { name: 'edit_file', label: '编辑文件', replacement: 'edit' },
  { name: 'list_dir', label: '列出目录', replacement: 'glob' },
  { name: 'find_by_name', label: '查找文件', replacement: 'glob' },
  { name: 'grep_search', label: '搜索文件内容', replacement: 'grep' },
  { name: 'run_command', label: '执行命令', replacement: 'bash' },
  { name: 'manage_task', label: '管理后台任务', replacement: 'job_list、job_output、job_kill' },
  { name: 'generate_image', label: '生成图片' },
]

export const NATIVE_TOOL_NAMES = NATIVE_TOOL_OPTIONS.map(tool => tool.name)

// agy 1.5.30 can reject these MCP resource helpers at executor creation.
// Accept old exclusions on input only. DSH supplies its own resource tools.
export const ACCEPTED_NATIVE_EXCLUSIONS = [...NATIVE_TOOL_NAMES, 'list_resources', 'read_resource']

/** Validate before inverting an exclusion list. A typo must never enable a tool. */
export function parseNativeExclusions(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some(name => typeof name !== 'string' || !ACCEPTED_NATIVE_EXCLUSIONS.includes(name))) {
    throw new TypeError('Invalid antigravity nativeExcludedTools')
  }
  return NATIVE_TOOL_NAMES.filter(name => raw.includes(name))
}

/** Only hide DSH duplicates when their entire function is provided by agy. */
export function selectDshTools(schemas: ToolSchema[], nativeTools: readonly string[]): ToolSchema[] {
  if (!nativeTools.length) return schemas
  const native = new Set(nativeTools)
  const duplicates = new Set<string>()
  for (const [builtin, dsh] of Object.entries({
    read_file: 'read', write_file: 'write', edit_file: 'edit', run_command: 'bash',
    grep_search: 'grep',
  })) {
    if (native.has(builtin)) duplicates.add(dsh)
  }
  // glob covers both directory listings and filename searches.
  if (native.has('list_dir') && native.has('find_by_name')) duplicates.add('glob')
  // DSH jobs and agy's own tasks have separate id spaces.
  if (native.has('manage_task') && native.has('run_command')) {
    for (const name of ['job_list', 'job_output', 'job_kill']) duplicates.add(name)
  }
  return schemas.filter(schema => !duplicates.has(schema.name))
}
