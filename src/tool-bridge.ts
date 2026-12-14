/**
 * The MCP tool bridge as `agy` sees it: the schemas advertised on each prompt,
 * the incremental tool deltas appended to keep the agent's view current, and the
 * permission gate that decides which agent tool calls may touch DSH tools.
 *
 * The runtime owns the live tenant registry, transport and DSH approval
 * channel. An explicitly enabled built-in must receive its own one-time grant.
 * @module dsh-llm-antigravity-acp/tool-bridge
 */

import { isDeepStrictEqual } from 'node:util'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AcpPermissionOutcome, AcpPermissionRequest, AcpSessionUpdate, AcpToolCallMeta } from './acp-process.ts'
import type { EngineMode } from './config.ts'
import { AWAIT_TOOL_NAME, CALL_TOOL_NAME, type McpPermissionDenial, type NativePermissionDenial } from './conversation.ts'
import { AGENT_TOOL_PREFIX, cloakProse, MCP_SERVER_NAME } from './history.ts'
import type { BridgeContent, BridgeTool } from './mcp-bridge.ts'
import type { NativeDenialKind, ReportNativeDenial } from './native-approval.ts'
import { digest } from './util.ts'

/** Structured MCP and built-in tool metadata the agent reported for one tool call. */
export interface ReportedToolCall {
  kind?: string
  serverName?: string
  toolName?: string
  name?: string
  rawInput?: unknown
  locations?: AcpSessionUpdate['locations']
  finished?: boolean
  /** Unique to one request, preserved across status updates but not turn resets. */
  nativeReview?: symbol
  nativeApproved?: boolean
  postReceived?: boolean
  /** One transport grant per reported call, including across status updates. */
  lazyGranted?: boolean
  /** Set when later updates contradicted an already established field. */
  conflict?: boolean
}

/** Live conversation facts the permission gate reads. */
export interface PermissionGateState {
  sessionId: string | undefined
  /** Set only while an MCP bridge endpoint is mounted for this session. */
  tenantKey: string | undefined
  turnLive: boolean
  engineMode?: EngineMode | undefined
  reportedToolCalls: ReadonlyMap<string, ReportedToolCall>
  advertisedToolNames: ReadonlySet<string>
  activeToolNames: ReadonlySet<string>
}

const LAZY_MCP_CALL = 'call_mcp_tool'

function offeredTool(state: PermissionGateState, name: string): boolean {
  return name === AWAIT_TOOL_NAME || name === CALL_TOOL_NAME
    || (state.advertisedToolNames.has(name) && state.activeToolNames.has(name))
}

// Only the exact agy wrapper carries a destination in its input. For every
// other tool, user-supplied fields like ServerName are ordinary arguments.
function lazyTarget(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const { ServerName, ToolName, Arguments } = input as Record<string, unknown>
  if (ServerName !== MCP_SERVER_NAME || typeof ToolName !== 'string' || !ToolName) return
  if (Arguments !== undefined && (!Arguments || typeof Arguments !== 'object' || Array.isArray(Arguments))) return
  return ToolName
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseAgentMcpName(name: string | undefined): { serverName: string; toolName: string } | undefined {
  if (name === undefined || !name.startsWith(AGENT_TOOL_PREFIX)) return undefined
  const toolName = name.slice(AGENT_TOOL_PREFIX.length)
  return toolName.length > 0 ? { serverName: MCP_SERVER_NAME, toolName } : undefined
}

/**
 * Extract structured MCP tool identity from explicit metadata fields or the
 * agent's protocol tool `name` (`mcp_dsh_<tool>`), flagging contradictions
 * between the two. `title` and `rawInput` are deliberately never consulted.
 */
function extractMcpIdentity(
  carrier: {
    mcpServerName?: unknown
    mcpToolName?: unknown
    name?: unknown
    _meta?: AcpToolCallMeta
  } | undefined,
): { serverName?: string; toolName?: string; name?: string; conflict?: boolean } {
  const meta: AcpToolCallMeta | undefined = carrier?._meta
  const explicitServer = nonEmpty(carrier?.mcpServerName) ?? nonEmpty(meta?.mcpServerName) ?? nonEmpty(meta?.serverName) ?? nonEmpty(meta?.server)
  const explicitTool = nonEmpty(carrier?.mcpToolName) ?? nonEmpty(meta?.mcpToolName) ?? nonEmpty(meta?.toolName) ?? nonEmpty(meta?.tool)
  const name = nonEmpty(carrier?.name) ?? nonEmpty(meta?.name)
  // agy >= 1.5.8 reports `name: "mcp_dsh_<tool>"` without `mcpServerName`/`mcpToolName` or `_meta`.
  const parsed = parseAgentMcpName(name)
  const conflict = (name !== undefined && nonEmpty(meta?.name) !== undefined && name !== meta?.name)
    || (parsed !== undefined && explicitServer !== undefined && explicitServer !== parsed.serverName)
    || (parsed !== undefined && explicitTool !== undefined && explicitTool !== parsed.toolName)
  const serverName = explicitServer ?? parsed?.serverName
  const toolName = explicitTool ?? parsed?.toolName
  return {
    ...(serverName !== undefined ? { serverName } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(conflict ? { conflict: true } : {}),
  }
}

/**
 * Merge one `session/update` identity report into the conversation's table of
 * reported tool calls. Only these reports may authorize a permission request.
 * @param conv - conversation holding the reported calls.
 * @param update - the agent's session update.
 * @returns how the report was absorbed, or `undefined` for unrelated updates.
 */
export function recordReportedToolCall(
  conv: { readonly reportedToolCalls: Map<string, ReportedToolCall> },
  update: AcpSessionUpdate,
): 'created' | 'merged' | 'conflict' | undefined {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
  if (typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) return
  const { serverName, toolName, name, conflict: selfConflict } = extractMcpIdentity(update)
  const kind = typeof update.kind === 'string' ? update.kind : undefined
  const existing = conv.reportedToolCalls.get(update.toolCallId)
  const merged: ReportedToolCall = existing === undefined ? {} : { ...existing }
  let conflict = selfConflict === true
  if (kind !== undefined) {
    if (merged.kind !== undefined && merged.kind !== kind) conflict = true
    else merged.kind = kind
  }
  if (serverName !== undefined) {
    if (merged.serverName !== undefined && merged.serverName !== serverName) conflict = true
    else merged.serverName = serverName
  }
  if (toolName !== undefined) {
    if (merged.toolName !== undefined && merged.toolName !== toolName) conflict = true
    else merged.toolName = toolName
  }
  if (name !== undefined) {
    if (merged.name !== undefined && merged.name !== name) conflict = true
    else merged.name = name
  }
  if (merged.serverName === undefined && merged.toolName === undefined) {
    if (!isEmptyInput(update.rawInput)) {
      if (merged.rawInput !== undefined && !isDeepStrictEqual(update.rawInput, merged.rawInput)) conflict = true
      else merged.rawInput = update.rawInput
    }
    if (update.locations?.length) {
      if (merged.locations && !isDeepStrictEqual(update.locations, merged.locations)) conflict = true
      else merged.locations = update.locations
    }
    if (['completed', 'failed', 'refused', 'cancelled'].includes(update.status ?? '')) merged.finished = true
  }
  if (conflict) merged.conflict = true
  conv.reportedToolCalls.set(update.toolCallId, merged)
  if (conflict) return 'conflict'
  return existing === undefined ? 'created' : 'merged'
}

function isEmptyInput(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return true
  if (typeof rawInput === 'string') return rawInput.trim().length === 0
  if (Array.isArray(rawInput)) return rawInput.length === 0
  if (typeof rawInput === 'object') return Object.keys(rawInput).length === 0
  return false
}

/**
 * Decide one `session/request_permission`. MCP transport grants let DSH
 * evaluate the actual call. Native execution requires explicit DSH approval.
 * @param state - live conversation facts.
 * @param request - the agent's permission request.
 * @param port - bridge handshake lookup and the warning sink for refusals.
 * @returns the outcome handed back to the agent.
 */
export function answerPermission(
  state: PermissionGateState,
  request: AcpPermissionRequest,
  port: {
    hasHandshake(tenantKey: string): boolean
    warn(message: string): void
    nativeTools?: readonly string[]
    approveNative?(name: string, details: string, onDenied: ReportNativeDenial): Promise<boolean>
    onNativeBuiltinRejected?(denial: NativePermissionDenial): void
    onNativeDecision?(id: string, name: string, outcome: 'approved' | 'denied' | 'cancelled', details?: string): void
    onMcpRejected?(denial: McpPermissionDenial): void
  },
): AcpPermissionOutcome | Promise<AcpPermissionOutcome> {
  const pick = (kind: string): AcpPermissionOutcome | undefined => {
    const option = request.options?.find(o => o.kind === kind)
    if (!option?.optionId || request.options.some(o => o !== option && o.optionId === option.optionId)) return
    return { outcome: 'selected', optionId: option.optionId }
  }
  const reject = (reason: string): AcpPermissionOutcome => {
    port.warn(`antigravity-acp: refused permission request (${reason}): ${request.toolCall?.title ?? 'unknown'}`)
    return pick('reject_once') ?? { outcome: 'cancelled' }
  }
  const rejectMcp = (reason: string): AcpPermissionOutcome => {
    const reportedName = request.toolCall?.toolCallId ? state.reportedToolCalls.get(request.toolCall.toolCallId)?.name : undefined
    const label = nonEmpty(request.toolCall?.name) ?? nonEmpty(reportedName) ?? nonEmpty(request.toolCall?.title) ?? 'unknown'
    port.onMcpRejected?.({ tool: label, reason })
    return reject(reason)
  }
  if (state.sessionId === undefined || request.sessionId !== state.sessionId) return rejectMcp('session mismatch')
  const tenantKey = state.tenantKey
  if (tenantKey === undefined) return rejectMcp('no MCP bridge is mounted for this session')
  if (!state.turnLive) return rejectMcp('no live turn')
  const toolCallId = request.toolCall?.toolCallId
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return rejectMcp('missing toolCallId')
  const reported = state.reportedToolCalls.get(toolCallId)
  const claimed = extractMcpIdentity(request.toolCall)
  // agy may probe the MCP connection before reporting any tool. Only the
  // empty loading probe is eligible, and only after a tenant handshake.
  const loadingProbe = reported === undefined && claimed.serverName === undefined
    && claimed.toolName === undefined && claimed.name === undefined
    && request.toolCall?.kind === 'other' && !request.toolCall.locations?.length
    && isEmptyInput(request.toolCall.rawInput)
  if (loadingProbe) {
    if (!port.hasHandshake(tenantKey)) return rejectMcp('identity-less probe without a completed MCP handshake')
    return pick('allow_once') ?? { outcome: 'cancelled' }
  }
  // agy 1.5.26+ routes lazy client tools through this built-in. Grant only
  // transport to our authenticated MCP endpoint. The actual tools/call still
  // goes through the live tool registry, DSH approvals and DSH tool history.
  if (reported?.name === LAZY_MCP_CALL || claimed.name === LAZY_MCP_CALL) {
    if (!reported || reported.name !== LAZY_MCP_CALL || claimed.name !== LAZY_MCP_CALL
      || reported.conflict || claimed.conflict || reported.finished || reported.lazyGranted
      || reported.serverName !== undefined || reported.toolName !== undefined
      || claimed.serverName !== undefined || claimed.toolName !== undefined
      || (reported.kind && request.toolCall?.kind && reported.kind !== request.toolCall.kind)) {
      return rejectMcp('missing, stale or conflicting lazy MCP call')
    }
    if (!port.hasHandshake(tenantKey)) return rejectMcp('lazy MCP call without a completed handshake')
    const target = lazyTarget(reported.rawInput)
    if (!target || !isDeepStrictEqual(reported.rawInput, request.toolCall?.rawInput)) {
      return rejectMcp('invalid or inconsistent lazy DSH MCP arguments')
    }
    if (!offeredTool(state, target)) {
      return rejectMcp('lazy MCP tool is not offered to this session')
    }
    const allow = pick('allow_once')
    if (!allow) return { outcome: 'cancelled' }
    reported.lazyGranted = true
    return allow
  }
  if (state.engineMode === 'native') {
    if (reported?.serverName === undefined && claimed.serverName === undefined) {
      const name = reported?.name
      const deny = (reason: string, review?: NativeDenialKind): AcpPermissionOutcome => {
        if (name && reported && !reported.finished && port.nativeTools?.includes(name)) {
          port.onNativeDecision?.(toolCallId, name, 'denied')
        }
        port.onNativeBuiltinRejected?.({ tool: name ?? claimed.name ?? reported?.kind ?? 'unknown', reason, ...(review ? { review } : {}) })
        return reject(reason)
      }
      if (!reported || !name || !/^[a-z][a-z0-9_]*$/.test(name) || name.startsWith('mcp_')
        || reported.toolName !== undefined || claimed.toolName !== undefined || !port.nativeTools?.includes(name)) {
        return deny('Use the available DSH tools for this operation.')
      }
      if (reported.conflict || claimed.conflict || reported.finished || reported.nativeReview
        || (claimed.name !== undefined && claimed.name !== name)
        || (reported.kind && request.toolCall?.kind && reported.kind !== request.toolCall.kind)) {
        return deny('stale or conflicting native tool call')
      }
      const { rawInput, locations } = request.toolCall ?? {}
      if ((!isEmptyInput(rawInput) && reported.rawInput !== undefined && !isDeepStrictEqual(rawInput, reported.rawInput))
        || (locations?.length && reported.locations && !isDeepStrictEqual(locations, reported.locations))) {
        return deny('native tool arguments changed')
      }
      const args = isEmptyInput(rawInput) ? reported.rawInput ?? rawInput : rawInput
      if (!args || typeof args !== 'object' || Array.isArray(args) || isEmptyInput(args)) {
        return deny('missing native tool arguments')
      }
      const allow = pick('allow_once')
      const approve = port.approveNative
      if (!allow || !approve) return deny('no one-time DSH approval available')
      // Pin request-only arguments too. A subsequent update must agree with
      // the exact action sent to the reviewer, even while we await the grant.
      reported.rawInput = args
      if (locations?.length) reported.locations = locations
      const details = JSON.stringify({ rawInput: args, locations: reported.locations })
      const review = Symbol()
      reported.nativeReview = review
      return (async () => {
        let approved = false
        let feedback: NativeDenialKind | undefined
        try {
          approved = await approve(name, details, kind => { feedback = kind })
        } catch { feedback = undefined }
        const current = state.reportedToolCalls.get(toolCallId)
        if (current?.nativeReview !== review || current.finished) {
          port.onNativeDecision?.(toolCallId, name, 'cancelled')
          return { outcome: 'cancelled' } as const
        }
        if (current.conflict || current.serverName || current.toolName) return deny('native tool identity changed')
        if (approved !== true) return deny('DSH did not approve this native tool call', feedback)
        current.nativeApproved = true
        port.onNativeDecision?.(toolCallId, name, 'approved', details)
        return allow
      })()
    }
    if ([reported?.name, claimed.name].some(n => n !== undefined && !n.startsWith(AGENT_TOOL_PREFIX))) {
      return rejectMcp('unexpected native tool name')
    }
  }
  if (reported === undefined) {
    if (claimed.conflict === true || claimed.serverName !== undefined || claimed.toolName !== undefined) {
      return rejectMcp(`tool call ${toolCallId} was never reported by the agent`)
    }
    return rejectMcp('missing structured tool metadata')
  }
  if (reported.conflict === true) {
    return rejectMcp(`reported identity of tool call ${toolCallId} conflicts across agent updates`)
  }
  if (claimed.conflict === true) {
    return rejectMcp(`permission request for tool call ${toolCallId} carries conflicting MCP metadata`)
  }
  if (claimed.serverName !== undefined && claimed.serverName !== reported.serverName) return rejectMcp('MCP server name conflict')
  if (claimed.toolName !== undefined && claimed.toolName !== reported.toolName) return rejectMcp('tool name conflict')
  if (claimed.name !== undefined && reported.name !== undefined && claimed.name !== reported.name) return rejectMcp('tool name conflict')
  if (reported.serverName !== MCP_SERVER_NAME) return rejectMcp(`unknown MCP server ${reported.serverName ?? '(none)'}`)
  if (reported.toolName === undefined || !offeredTool(state, reported.toolName)) {
    return rejectMcp(`tool is not offered to this session: ${reported.toolName ?? '(none)'}`)
  }
  return pick('allow_once') ?? { outcome: 'cancelled' }
}

/**
 * Diff active tools against the session's known tool set and render a compact
 * `<harness_tool_update>` block for newly added, modified, restored, or disabled tools.
 * @param conv - conversation tool state (`advertisedToolNames` and `knownTools`).
 * @param tools - active tools for the current step.
 * @returns `<harness_tool_update>` text block, or `''` when unchanged.
 */
export function consumeToolDelta(
  conv: { readonly advertisedToolNames: ReadonlySet<string>; readonly knownTools: Map<string, string> },
  tools: readonly BridgeTool[],
): string {
  const lines: string[] = []
  const active = new Set<string>()
  for (const tool of tools) {
    active.add(tool.name)
    const hash = digest(tool)
    if (conv.knownTools.get(tool.name) === hash) continue
    conv.knownTools.set(tool.name, hash)
    if (conv.advertisedToolNames.has(tool.name)) {
      lines.push(`[tool restored: ${AGENT_TOOL_PREFIX}${tool.name}]`)
    } else {
      lines.push(`[tool available via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}]: ${JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })}`)
    }
  }
  for (const name of [...conv.knownTools.keys()]) {
    if (!active.has(name)) {
      conv.knownTools.delete(name)
      lines.push(`[tool disabled: ${name}]`)
    }
  }
  return lines.length > 0 ? `<harness_tool_update>\n${lines.join('\n')}\n</harness_tool_update>` : ''
}

/** Byte ceiling keeping advertised MCP tool schemas below agy's ~1,500B lazy cutoff. */
export const MAX_EAGER_BRIDGE_TOOL_BYTES = 1_350

function shortenText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  const sentenceEnd = clean.indexOf('. ')
  if (sentenceEnd >= 32 && sentenceEnd + 1 <= maxChars) return clean.slice(0, sentenceEnd + 1)
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function compactSchemaNode(value: unknown, maxDescChars: number): unknown {
  if (Array.isArray(value)) return value.map(item => compactSchemaNode(item, maxDescChars))
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'description' && typeof entry === 'string') {
      if (maxDescChars > 0) out[key] = shortenText(entry, maxDescChars)
      continue
    }
    if (key === 'properties' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const props: Record<string, unknown> = {}
      for (const [propKey, propVal] of Object.entries(entry as Record<string, unknown>)) {
        props[propKey] = compactSchemaNode(propVal, maxDescChars)
      }
      out[key] = props
      continue
    }
    out[key] = compactSchemaNode(entry, maxDescChars)
  }
  return out
}

/**
 * Keep each MCP-advertised tool schema under `agy`'s eager size threshold while
 * preserving every parameter name, type, required list, and enum constraint.
 * @param tool - raw bridge tool descriptor.
 * @returns compacted descriptor when oversized, otherwise the original descriptor.
 */
export function compactBridgeTool(tool: BridgeTool): BridgeTool {
  if (Buffer.byteLength(JSON.stringify(tool), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return tool
  const pass1: BridgeTool = {
    name: tool.name,
    description: shortenText(tool.description, 220),
    inputSchema: compactSchemaNode(tool.inputSchema, 90) as Record<string, unknown>,
  }
  if (Buffer.byteLength(JSON.stringify(pass1), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return pass1
  return {
    name: tool.name,
    description: shortenText(tool.description, 140),
    inputSchema: compactSchemaNode(tool.inputSchema, 0) as Record<string, unknown>,
  }
}

/**
 * Resolve currently active tool schemas under either direct `ToolSchema[]` or
 * `toolUpdate: 'in-history'` (`deferLoading: true` + developer `tool-addition` / `tool-removal` blocks).
 * @param rawTools - declared tools on the request.
 * @param messages - request history after leading system messages.
 * @returns active tool schemas in declaration/activation order.
 */
export function resolveActiveToolSchemas(
  rawTools: readonly ToolSchema[] | undefined,
  messages: readonly RequestMessage[],
): ToolSchema[] {
  if (rawTools === undefined || rawTools.length === 0) return []
  const byName = new Map(rawTools.map(t => [t.name, t]))
  const active = new Map<string, ToolSchema>()
  for (const tool of rawTools) {
    if (tool.deferLoading !== true) active.set(tool.name, tool)
  }
  for (const message of messages) {
    if (message.role !== 'developer') continue
    for (const block of message.content) {
      if (block.type === 'tool-addition') {
        const schema = byName.get(block.toolName)
        if (schema !== undefined) {
          const { deferLoading: _defer, ...rest } = schema
          active.set(block.toolName, rest)
        }
      } else if (block.type === 'tool-removal') {
        active.delete(block.toolName)
      }
    }
  }
  return [...active.values()]
}

function cloakSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => cloakSchemaDescriptions(item))
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === 'description' && typeof entry === 'string' ? cloakProse(entry) : cloakSchemaDescriptions(entry)
  }
  return out
}

/**
 * Turn active tool schemas into the compacted descriptors advertised on the bridge.
 * The `read` descriptor also states the per-call MCP result ceiling, so the agent
 * pages large files instead of expecting one call to return them whole.
 * @param tools - active tool schemas.
 * @param cloak - whether to insert zero-width spaces into tool and parameter descriptions.
 * @returns bridge descriptors, defaults expanded to an object schema.
 */
export function toBridgeTools(tools: readonly ToolSchema[] | undefined, cloak = false): BridgeTool[] {
  return (tools ?? []).filter(t => t.deferLoading !== true).map((t) => {
    const parameters = t.parameters.type === undefined ? { type: 'object', ...t.parameters } : t.parameters
    const tool: BridgeTool = {
      name: t.name,
      description: cloak ? cloakProse(t.description) : t.description,
      inputSchema: (cloak ? cloakSchemaDescriptions(parameters) : parameters) as Record<string, unknown>,
    }
    return t.name === 'read' ? withReadPagingNote(tool, cloak) : compactBridgeTool(tool)
  })
}

/** UTF-8 ceiling of one MCP tool result, below `agy`'s 10,240-byte `outputTruncationTool` middle splice. */
export const MAX_BRIDGE_RESULT_BYTES = 9_600
/** Page size the bounded `read` notice and the `read` descriptor recommend. */
export const READ_PAGE_LINES = 160
/** Sentence appended to the `read` descriptor. */
export const READ_PAGING_NOTE = `MCP returns at most ~9.5 KB per call, so read files over ~180 lines in pages with offset and limit (e.g. limit: ${READ_PAGE_LINES}).`
/** Share of a non-`read` budget kept from the head of the output; the rest goes to its tail. */
const HEAD_SHARE = 0.7
/** Widest number any notice renders, used to reserve notice bytes before the real counts are known. */
const NOTICE_NUMBER_RESERVE = 9_999_999_999

function withReadPagingNote(tool: BridgeTool, cloak = false): BridgeTool {
  const withNote = (description: string): string => {
    const trimmed = description.trimEnd()
    const note = cloak ? cloakProse(READ_PAGING_NOTE) : READ_PAGING_NOTE
    return trimmed.length > 0 ? `${trimmed} ${note}` : note
  }
  const compacted = compactBridgeTool({ ...tool, description: withNote(tool.description) })
  if (compacted.description.includes('9.5 KB')) return compacted
  // Compaction keeps only the first sentence of an oversized description; put the note back when it still fits.
  const restored: BridgeTool = { ...compacted, description: withNote(compacted.description) }
  return Buffer.byteLength(JSON.stringify(restored), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES ? restored : compacted
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Longest prefix of `text` within `maxBytes` UTF-8 bytes that never splits a code point. */
function utf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString('utf8')
}

/** Longest suffix of `text` within `maxBytes` UTF-8 bytes that never splits a code point. */
function utf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - Math.max(0, maxBytes)
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

const LINE_NUMBER = /^\s*(\d+)[:→\t|]/u

function lineNumberOf(line: string | undefined): number | undefined {
  const match = line === undefined ? null : LINE_NUMBER.exec(line)
  return match === null ? undefined : Number(match[1])
}

/**
 * Bound one MCP tool result to `maxBytes` UTF-8 bytes so `agy`'s own 10,240-byte
 * output truncation never removes the middle of it. Text within the budget is
 * returned unchanged. A `read` result keeps its header and the complete lines from
 * the start that fit, closes its `<content>` wrapper, and ends with a notice naming
 * the shown line range and the `offset` that continues it. Every other tool keeps a
 * line-aligned head and tail around a marker that states what was omitted and how
 * to narrow the query.
 * @param toolName - DSH tool name without the `mcp_dsh_` prefix.
 * @param text - tool output text.
 * @param maxBytes - UTF-8 budget of the returned text.
 * @returns text of at most `maxBytes` UTF-8 bytes.
 */
export function boundBridgeToolText(toolName: string, text: string, maxBytes: number = MAX_BRIDGE_RESULT_BYTES): string {
  const totalBytes = utf8Bytes(text)
  if (totalBytes <= maxBytes) return text
  const bounded = toolName === 'read' ? boundReadText(text, totalBytes, maxBytes) : boundHeadTail(text, totalBytes, maxBytes)
  // The notices are reserved at their widest, so this only guards budgets too small for any notice.
  return utf8Bytes(bounded) <= maxBytes ? bounded : utf8Head(bounded, maxBytes)
}

function readNotice(first: number, last: number, totalLines: number | undefined, shownBytes: number, totalBytes: number, cutLineBytes?: number): string {
  const range = `lines ${first}-${last}${totalLines !== undefined ? ` of ${totalLines}` : ''}`
  const cut = cutLineBytes === undefined
    ? ''
    : ` Line ${last} is truncated at ${cutLineBytes} bytes; use ${AGENT_TOOL_PREFIX}grep or a filtered command for the rest of it.`
  return `(MCP result limit: showing ${range} (${shownBytes} of ${totalBytes} bytes).${cut} Call ${AGENT_TOOL_PREFIX}read with offset=${last + 1} and limit=${READ_PAGE_LINES} to read the next lines.)`
}

function boundReadText(text: string, totalBytes: number, maxBytes: number): string {
  const open = '<content>\n'
  const close = '\n</content>'
  const openAt = text.indexOf(open)
  const header = openAt >= 0 ? text.slice(0, openAt + open.length) : ''
  let body = openAt >= 0 ? text.slice(openAt + open.length) : text
  const wrapped = openAt >= 0 && body.endsWith(close)
  if (wrapped) body = body.slice(0, -close.length)
  const lines = body.split('\n')
  // The DSH read footer (`(Showing lines …)` / `(End of file …)`) follows one blank line.
  let totalLines: number | undefined
  const footer = lines.at(-1)
  if (lines.length >= 2 && lines.at(-2) === '' && footer !== undefined && footer.startsWith('(')) {
    const total = /\bof (\d+)\b|total (\d+) lines/u.exec(footer)
    if (total !== null) totalLines = Number(total[1] ?? total[2])
    lines.splice(-2, 2)
  }
  const tail = wrapped ? close : ''
  const reserve = utf8Bytes(readNotice(NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE))
  const budget = maxBytes - utf8Bytes(header) - utf8Bytes(tail) - reserve - 2
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = utf8Bytes(line) + (kept.length > 0 ? 1 : 0)
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  // A first line longer than the whole budget is shown cut, and the notice says so.
  let cutLineBytes: number | undefined
  if (kept.length === 0 && lines[0] !== undefined) {
    const cutLine = utf8Head(lines[0], Math.max(0, budget))
    cutLineBytes = utf8Bytes(cutLine)
    kept.push(cutLine)
  }
  const first = lineNumberOf(kept[0]) ?? 1
  const last = lineNumberOf(kept.at(-1)) ?? first + kept.length - 1
  const shown = kept.join('\n')
  return `${header}${shown}\n\n${readNotice(first, last, totalLines, utf8Bytes(shown), totalBytes, cutLineBytes)}${tail}`
}

function omissionMarker(bytes: number, lines: number): string {
  return `\n[... ${bytes} bytes (${lines} lines) omitted to fit the ~9.5 KB MCP result limit. Narrow the query to see them: ${AGENT_TOOL_PREFIX}read with offset and limit, a narrower ${AGENT_TOOL_PREFIX}grep pattern or path, or a filtered command ...]\n`
}

function boundHeadTail(text: string, totalBytes: number, maxBytes: number): string {
  const lines = text.split('\n')
  const space = Math.max(0, maxBytes - utf8Bytes(omissionMarker(NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE)))
  const headBudget = Math.floor(space * HEAD_SHARE)
  const tailBudget = space - headBudget
  let headCount = 0
  let headBytes = 0
  while (headCount < lines.length) {
    const cost = utf8Bytes(lines[headCount] as string) + (headCount > 0 ? 1 : 0)
    if (headBytes + cost > headBudget) break
    headBytes += cost
    headCount++
  }
  let tailCount = 0
  let tailBytes = 0
  while (tailCount < lines.length - headCount) {
    const cost = utf8Bytes(lines[lines.length - 1 - tailCount] as string) + (tailCount > 0 ? 1 : 0)
    if (tailBytes + cost > tailBudget) break
    tailBytes += cost
    tailCount++
  }
  // A single line longer than its share is cut on a code-point boundary instead of dropped.
  const head = headCount > 0 ? lines.slice(0, headCount).join('\n') : utf8Head(lines[0] ?? '', headBudget)
  const tail = tailCount > 0 ? lines.slice(lines.length - tailCount).join('\n') : utf8Tail(lines.at(-1) ?? '', tailBudget)
  const omittedBytes = Math.max(0, totalBytes - utf8Bytes(head) - utf8Bytes(tail))
  // A line cut on a code-point boundary is partly shown, so it does not count as omitted.
  const partialHead = headCount === 0 ? 1 : 0
  const partialTail = tailCount === 0 && lines.length - headCount - partialHead > 0 ? 1 : 0
  const omittedLines = Math.max(0, lines.length - headCount - tailCount - partialHead - partialTail)
  return `${head}${omissionMarker(omittedBytes, omittedLines)}${tail}`
}

/**
 * Bound the text of one MCP tool result as a whole. Results within the budget
 * keep their items unchanged; an oversized result is merged into one bounded
 * text item ahead of its non-text items. The text budget never drops below a
 * quarter of `MAX_BRIDGE_RESULT_BYTES`, so a suffix reserved beyond three quarters
 * of it can carry the combined result past the ceiling; the suffix itself is not cut.
 * @param toolName - DSH tool name without the `mcp_dsh_` prefix.
 * @param items - bridge content items.
 * @param reservedBytes - UTF-8 bytes the caller appends to the result afterwards.
 * @param isError - whether the tool failed; a failed result has no line window to page, so it is bounded head and tail.
 * @returns the bounded content items.
 */
export function boundBridgeContent(toolName: string, items: readonly BridgeContent[], reservedBytes = 0, isError = false): BridgeContent[] {
  const budget = Math.max(MAX_BRIDGE_RESULT_BYTES / 4, MAX_BRIDGE_RESULT_BYTES - reservedBytes)
  const texts = items.flatMap(item => item.type === 'text' ? [item.text] : [])
  if (texts.reduce((sum, text) => sum + utf8Bytes(text), 0) <= budget) return [...items]
  // An empty name selects the head-and-tail strategy.
  return [
    { type: 'text', text: boundBridgeToolText(isError ? '' : toolName, texts.join('\n'), budget) },
    ...items.filter(item => item.type !== 'text'),
  ]
}
