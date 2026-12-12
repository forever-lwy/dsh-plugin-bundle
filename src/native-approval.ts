/** The host forwards every own approval field to the browser. Keep review
 * metadata in-process, keyed by the exact request that DSH dispatches. */
type LocalizedText = { en: string; zh: string }

export type NativeDenialKind = 'rework' | 'block'
export type ReportNativeDenial = (kind: NativeDenialKind) => void

interface NativeReview {
  readonly toolName: string
  readonly details: string
  readonly cwd?: string
  readonly workspaceRoot?: string
  showReview(note: LocalizedText): void
  reportDenial: ReportNativeDenial
}

export interface NativeRequest {
  readonly agent: object
  readonly toolName: string
  readonly signal: AbortSignal
  readonly reason: string
  readonly displayReason: LocalizedText
}

const pending = new WeakMap<object, NativeReview>()

/** Optional Cordis service for dsh-auto-review. No metadata travels over RPC. */
export const nativeApprovals = Object.freeze({
  get: (request: object) => pending.get(request),
})

/** Ask once. Keep the audit reason immutable across model and manual review.
 * The browser gets the model's handoff note before the original arguments. */
export async function requestNativeApproval(
  approval: { request(input: NativeRequest): Promise<string> },
  agent: object, toolName: string, details: string, signal: AbortSignal,
  policy?: { mode: string; workspaceRoot: string }, cwd?: string, onDenied?: ReportNativeDenial,
): Promise<string> {
  const environment = JSON.stringify({ mode: policy?.mode, workspaceRoot: policy?.workspaceRoot, cwd })
  const zh = `Antigravity 原生工具 ${toolName} 的例行单次审批。agy 使用进程权限执行，DSH 工具沙箱不约束本次操作。此流程本身不申请提权，无需先在沙箱内尝试。审批依据为用户授权、目标路径及操作的实际影响。会话环境 ${environment}。调用参数 ${details}`
  const en = `One-time review of the Antigravity native tool ${toolName}. agy runs with its process permissions outside the DSH tool sandbox. This workflow requests no additional privileges and requires no prior sandbox attempt. Review the user's authorization, targets and actual effects. Session ${environment}. Arguments ${details}`
  let display = { zh, en }
  let denial: NativeDenialKind | undefined
  const request: NativeRequest = {
    agent, toolName, signal, reason: zh,
    get displayReason() { return display },
  }
  pending.set(request, Object.freeze({
    toolName, details,
    ...(cwd ? { cwd } : {}),
    ...(policy?.workspaceRoot ? { workspaceRoot: policy.workspaceRoot } : {}),
    showReview(note: LocalizedText) {
      if (signal.aborted || !pending.has(request)) return
      display = { zh: `${note.zh} · ${zh}`, en: `${note.en} · ${en}` }
    },
    // Only a fixed hint may reach the agent. A hard block always wins.
    reportDenial(kind: NativeDenialKind) {
      if (signal.aborted || !pending.has(request) || denial === 'block') return
      if (kind === 'block' || kind === 'rework') denial = kind
    },
  }))
  try {
    const outcome = await approval.request(request)
    if (outcome === 'rejected' && !signal.aborted && denial) onDenied?.(denial)
    return outcome
  } finally {
    pending.delete(request)
  }
}
