/** Official ACP compaction policy adapted from dsh-plugin-bundle 0.4.13. */
import { statSync } from 'node:fs'
import { UNLOCKED_CONTEXT_WINDOW } from './preflight.ts'

export const COMPACT_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
const OFFICIAL_DEFAULT = 512_000
// Conservative plugin policy, not a claim about every model's physical capacity.
// See google-antigravity/antigravity-cli#2028: 950K can compact at 786,432.
export const OFFICIAL_LIMIT = 786_432

/** Parse documented decimal K/M and model-relative percentage overrides. */
export function compactTokens(value: string | undefined, capacity = UNLOCKED_CONTEXT_WINDOW): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([KM%]?)$/i.exec(value?.trim() ?? '')
  if (!match) return undefined
  const suffix = match[2]?.toUpperCase()
  const n = Number(match[1])
  if (suffix === '%' && n > 100) return undefined
  const tokens = Math.floor(suffix === '%' ? n * capacity / 100 : n * (suffix === 'M' ? 1_000_000 : suffix === 'K' ? 1000 : 1))
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined
}

/** User-specified overrides are ceilings. Auto follows the CLI override when present. */
export function officialWindow(configured: number, override: string | undefined, capacity = UNLOCKED_CONTEXT_WINDOW): number {
  const env = compactTokens(override, capacity)
  return Math.min(configured || env || OFFICIAL_DEFAULT, env ?? OFFICIAL_LIMIT, OFFICIAL_LIMIT, capacity)
}

export function fileStamp(path: string): string {
  try {
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '-'
  } catch { return 'unavailable' }
}
