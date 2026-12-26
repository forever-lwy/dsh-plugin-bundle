/**
 * Startup preparation: locate the official `agy` binary, verify (and when
 * allowed, apply) the local context-window unlock, and lay out the isolated
 * Antigravity home that ACP sessions use.
 *
 * Native agents ask DSH before running built-ins. The bridge agent delegates
 * tool execution to DSH, where the DSH sandbox also applies.
 * @module dsh-llm-antigravity-acp/preflight
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import type { EngineMode } from './config.ts'
import { NATIVE_TOOL_NAMES } from './native-tools.ts'
import { readPluginVersion } from './run-fingerprint.ts'

/** Agent id installed in the isolated home. */
export const BRIDGE_AGENT = 'dsh-bridge'
export const NATIVE_AGENT = 'dsh-native'
export const REVIEW_AGENT = 'dsh-native-review'
/** Minimum official CLI version supporting `agy acp --process-per-session`. */
export const MIN_AGY_VERSION: readonly [number, number, number] = [1, 4, 12]
/** Default model display name pre-seeded into isolated `settings.json` files. */
export const DEFAULT_SEEDED_MODEL = 'Gemini 4 Hydrogen (High)'
/** Default context-window label aligned with `~/.gemini/antigravity-cli/settings.json`. */
export const DEFAULT_SEEDED_CONTEXT_WINDOW = '512K'
/** Conservative fallback when CLI support cannot be verified. */
export const LOCKED_CONTEXT_WINDOW = 256_000
/** Physical context window of the Gemini 4, Gemini 3.8, and Claude 5.5 families. */
export const UNLOCKED_CONTEXT_WINDOW = 1_048_576
/** GPT-OSS 120B keeps its own 128K-class window and is not covered by the unlock. */
export const GPT_OSS_CONTEXT_WINDOW = 131_072

/** Output of one finished helper command. */
export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs one helper command to completion. */
export type CommandRunner = (argv: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CommandOutput>

/** Result of the context-unlock check. */
export interface UnlockState {
  /** Official compaction support does not lift the per-message limit. */
  status: 'official' | 'unlocked' | 'locked' | 'unknown'
  /** Whether this preflight applied the unlock. */
  applied: boolean
  /** Human-readable summary. */
  detail: string
}

/** Prepared launch facts. */
export interface PreflightResult {
  binary: string
  version: string
  home: string
  workspace: string
  logFile: string
  unlock: UnlockState
}

/** Platform and environment overrides for executable discovery tests. */
export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

function isUsableBinary(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate)
    return st.isFile() && (platform !== 'win32' || st.size > 0)
  } catch (_missingBinary) {
    return false
  }
}

function sameResolvedPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
function splitPathDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs: string[] = []
  for (const part of raw.split(sep)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, '$1')
    if (cleaned.length > 0) dirs.push(cleaned)
  }
  return dirs
}

/**
 * Locate the `agy` executable.
 * @param configured - configured absolute path, or empty.
 * @param options - optional platform/env overrides for testing.
 * @returns the executable path.
 */
export function resolveAgyBinary(configured: string, options: ResolveBinaryOptions = {}): string {
  const platform = options.platform ?? process.platform
  if (configured.length > 0) {
    if (!isAbsolute(configured)) throw new Error(`antigravity-acp: command must be an absolute path, got ${configured}`)
    if (!existsSync(configured)) throw new Error(`antigravity-acp: configured agy binary not found at ${configured}`)
    return configured
  }
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy'
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
      ? env.LOCALAPPDATA
      : join(home, 'AppData', 'Local')
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'))
    candidates.push(join(home, '.local', 'bin', 'agy.exe'))
  } else {
    candidates.push(join(home, '.local', 'bin', 'agy'))
  }
  for (const dir of splitPathDirs(env, platform)) {
    candidates.push(join(dir, exeName))
  }
  const found = candidates.find(candidate => isUsableBinary(candidate, platform))
  if (found === undefined) {
    throw new Error('antigravity-acp: the Antigravity CLI (agy) was not found; install it from https://antigravity.google/docs/install?tab=cli and sign in once with `agy`')
  }
  return found
}

/**
 * Locate a working Python 3 command for `agy-patch.py`, skipping Windows Store
 * zero-byte `WindowsApps\python*.exe` alias stubs.
 * @param options - optional platform/env overrides for testing.
 * @returns command argv prefix (e.g. `['D:\\Python\\python.exe']` or `['C:\\Windows\\py.exe', '-3']`).
 */
export function resolvePythonArgv(options: ResolveBinaryOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return [existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3']
  }
  const env = options.env ?? process.env
  for (const dir of splitPathDirs(env, platform)) {
    if (/[/\\]Microsoft[/\\]WindowsApps(?:[/\\]|$)/i.test(dir)) continue
    for (const name of ['python.exe', 'python3.exe']) {
      const candidate = join(dir, name)
      try {
        if (statSync(candidate).size > 0) return [candidate]
      } catch (_missingPython) {
        // Candidate does not exist in this PATH entry.
      }
    }
  }
  const sysRoot = env.SystemRoot && env.SystemRoot.length > 0 ? env.SystemRoot : 'C:\\Windows'
  const pyLauncher = join(sysRoot, 'py.exe')
  if (existsSync(pyLauncher)) return [pyLauncher, '-3']
  return ['python']
}

/** Only a recognized CLI version can select a version-dependent context policy. */
export function agyAtLeast(version: string, minimum: readonly [number, number, number]): boolean | undefined {
  const match = /^(?:(?:antigravity(?:\s+cli)?|agy)\s+)?v?(\d+)\.(\d+)\.(\d+)(?:\s|[+-]|$)/i.exec(version.trim())
  if (!match) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const [minMajor, minMinor, minPatch] = minimum
  return major > minMajor
    || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)))
}

export function assertSupportedAgyVersion(version: string, binary: string): void {
  if (agyAtLeast(version, MIN_AGY_VERSION) === false) {
    throw new Error(
      `antigravity-acp: Antigravity CLI ${version.trim()} at ${binary} is too old (requires >= ${MIN_AGY_VERSION.join('.')}); run \`agy update\` to upgrade`,
    )
  }
}

export function resolveDshHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
}

/**
 * Legacy default isolated home used before persistent account sandboxes moved
 * out of the cache tree.
 * @param env - optional environment override for tests.
 * @returns `$DSH_HOME/cache/antigravity-acp`, or `~/.dsh/cache/antigravity-acp`.
 */
export function legacyDefaultHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return join(resolveDshHome(env), 'cache', 'antigravity-acp')
}

/**
 * Default isolated home.
 * @param env - optional environment override for tests.
 * @returns `$DSH_HOME/storages/antigravity-acp`, or `~/.dsh/storages/antigravity-acp`.
 */
export function defaultHome(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  return join(resolveDshHome(env), 'storages', 'antigravity-acp')
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch (_unreadableFile) {
    // Missing or unreadable entries are treated as absent.
    return false
  }
}

function hasRegularFile(dir: string): boolean {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch (_unreadableDir) {
    // Unreadable directories carry no recoverable regular files.
    return false
  }
  for (const name of entries) {
    const entryPath = join(dir, name)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(entryPath)
    } catch (_unreadableEntry) {
      // Skip entries that vanish or cannot be stat'd.
      continue
    }
    if (st.isFile()) return true
    if (st.isDirectory() && hasRegularFile(entryPath)) return true
  }
  return false
}

const CROSS_OR_LOCKED_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'EBUSY'])

function movePath(src: string, dst: string): void {
  try {
    renameSync(src, dst)
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (!code || !CROSS_OR_LOCKED_CODES.has(code)) throw error
  }
  try {
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EACCES') throw error
    cpSync(src, dst, {
      recursive: true,
      filter: (entryPath) => {
        try {
          return !lstatSync(entryPath).isSymbolicLink()
        } catch (_vanishedEntry) {
          // Skip entries that vanish during copy.
          return false
        }
      },
    })
  }
  try {
    rmSync(src, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
  }
}

/**
 * Move persistent account sandboxes and catalog state from the legacy cache
 * directory into `targetHome`, ignoring wiped skeletons that hold only empty
 * directories or broken symlinks.
 * @param targetHome - destination persistent home.
 * @param legacyHome - legacy cache home to migrate from.
 * @returns whether anything moved and the list of migrated account ids.
 */
export function migrateLegacyHome(
  targetHome: string = defaultHome(),
  legacyHome: string = legacyDefaultHome(),
): { moved: boolean; accountsMoved: string[] } {
  if (sameResolvedPath(targetHome, legacyHome) || !existsSync(legacyHome) || !hasRegularFile(legacyHome)) {
    return { moved: false, accountsMoved: [] }
  }
  const accountsMoved: string[] = []
  if (!existsSync(targetHome)) {
    mkdirSync(dirname(targetHome), { recursive: true })
    movePath(legacyHome, targetHome)
    const targetAccounts = join(targetHome, 'accounts')
    if (existsSync(targetAccounts)) {
      let entries: string[]
      try {
        entries = readdirSync(targetAccounts)
      } catch (_unreadableAccounts) {
        // An unreadable target accounts directory yields no account list.
        entries = []
      }
      for (const name of entries) {
        let isDir = false
        try {
          isDir = lstatSync(join(targetAccounts, name)).isDirectory()
        } catch (_unreadableAccount) {
          // Skip entries that vanish between readdir and lstat.
          isDir = false
        }
        if (isDir) accountsMoved.push(name)
      }
    }
    return { moved: true, accountsMoved }
  }
  const legacyAccounts = join(legacyHome, 'accounts')
  const targetAccounts = join(targetHome, 'accounts')
  if (existsSync(legacyAccounts)) {
    let entries: string[]
    try {
      entries = readdirSync(legacyAccounts)
    } catch (_unreadableLegacyAccounts) {
      // Unreadable legacy accounts dir cannot be enumerated.
      entries = []
    }
    for (const name of entries) {
      const src = join(legacyAccounts, name)
      const dst = join(targetAccounts, name)
      let isDir = false
      try {
        isDir = lstatSync(src).isDirectory()
      } catch (_unreadableLegacyAccount) {
        // Skip entries that vanish between readdir and lstat.
        isDir = false
      }
      if (!isDir || !hasRegularFile(src)) continue
      if (existsSync(dst)) {
        let dstIsEmptyDir = false
        try {
          dstIsEmptyDir = lstatSync(dst).isDirectory() && !hasRegularFile(dst)
        } catch (_unreadableDst) {
          // Leave unreadable existing targets untouched.
          dstIsEmptyDir = false
        }
        if (!dstIsEmptyDir) continue
        rmSync(dst, { recursive: true, force: true })
      }
      mkdirSync(targetAccounts, { recursive: true })
      movePath(src, dst)
      accountsMoved.push(name)
    }
  }
  let movedTopLevel = false
  for (const name of ['catalog.json', 'session-index.json']) {
    const src = join(legacyHome, name)
    const dst = join(targetHome, name)
    if (!existsSync(dst) && isRegularFile(src)) {
      movePath(src, dst)
      movedTopLevel = true
    }
  }
  return { moved: accountsMoved.length > 0 || movedTopLevel, accountsMoved }
}

/**
 * Seed or refresh the isolated `antigravity-oauth-token` file from the account's
 * CLI home (`<userHome>/.gemini/antigravity-cli` or `<userHome>/.gemini/antigravity`)
 * whenever the host uses file-backed token storage (Windows / headless Linux)
 * or the user signed in again from a terminal.
 * @param home - isolated `--gemini-dir` root.
 * @param userHome - user home owning the source token file.
 */
export function syncOAuthToken(home: string, userHome: string = homedir(), mirrorToCli = false): void {
  const appData = join(home, 'agy')
  const dst = join(appData, 'antigravity-oauth-token')
  const cliDir = join(userHome, '.gemini', 'antigravity-cli')
  const cliTok = join(cliDir, 'antigravity-oauth-token')
  const sources = [
    cliTok,
    join(userHome, '.gemini', 'antigravity', 'antigravity-oauth-token'),
  ]
  let newestSrc: { path: string; mtimeMs: number; atime: Date; mtime: Date } | undefined
  for (const candidate of sources) {
    try {
      const st = statSync(candidate)
      if (st.size > 0 && (newestSrc === undefined || st.mtimeMs > newestSrc.mtimeMs)) {
        newestSrc = { path: candidate, mtimeMs: st.mtimeMs, atime: st.atime, mtime: st.mtime }
      }
    } catch (_missingSrc) {
      // Source token file does not exist.
    }
  }
  let dstStat: ReturnType<typeof statSync> | undefined
  try {
    const st = statSync(dst)
    if (st.size > 0) dstStat = st
  } catch (_missingDst) {
    // Destination token file does not exist yet.
  }
  if (newestSrc !== undefined && (dstStat === undefined || newestSrc.mtimeMs > dstStat.mtimeMs)) {
    mkdirSync(appData, { recursive: true })
    copyFileSync(newestSrc.path, dst)
    try {
      chmodSync(dst, 0o600)
    } catch (_advisoryMode) {
      // Mode bits are advisory on Windows.
    }
    try {
      utimesSync(dst, newestSrc.atime, newestSrc.mtime)
    } catch (_advisoryTime) {
      // Best-effort timestamp preservation.
    }
    try {
      const st = statSync(dst)
      if (st.size > 0) dstStat = st
    } catch (_unreadableDst) {
      // Ignore if unreadable immediately after write.
    }
  }
  // On file-backed hosts (Windows / headless Linux), mirror a newer or pre-seeded
  // `agy/antigravity-oauth-token` back to `<userHome>/.gemini/antigravity-cli`
  // so `agy -p /usage` (which reads `%USERPROFILE%/.gemini/antigravity-cli`) stays
  // aligned with `agy acp --gemini-dir <home> --app-data-dir agy`.
  if (mirrorToCli && dstStat !== undefined && !sameResolvedPath(userHome, homedir())) {
    let cliStat: ReturnType<typeof statSync> | undefined
    try {
      const st = statSync(cliTok)
      if (st.size > 0) cliStat = st
    } catch (_missingCli) {
      // CLI token file does not exist yet.
    }
    if (cliStat === undefined || dstStat.mtimeMs > cliStat.mtimeMs) {
      mkdirSync(cliDir, { recursive: true })
      copyFileSync(dst, cliTok)
      try {
        chmodSync(cliTok, 0o600)
      } catch (_advisoryMode) {
        // Mode bits are advisory on Windows.
      }
      try {
        utimesSync(cliTok, dstStat.atime, dstStat.mtime)
      } catch (_advisoryTime) {
        // Best-effort timestamp preservation.
      }
    }
  }
}

/**
 * Native uses a per-tool CLI allowlist. Only bridge replaces
 * Antigravity's default prompt components. Keep the inactive agent out of
 * discovery when switching modes in the same account home.
 */
export function syncBridgeAgent(home: string, engineMode: EngineMode, nativeTools: readonly string[] = NATIVE_TOOL_NAMES): void {
  const native = engineMode === 'native'
  const name = native ? NATIVE_AGENT : BRIDGE_AGENT
  const inactive = native ? BRIDGE_AGENT : NATIVE_AGENT
  rmSync(join(home, 'config', 'plugins', inactive), { recursive: true, force: true })
  if (native) rmSync(join(home, 'agy', 'plugin_data', BRIDGE_AGENT), { recursive: true, force: true })
  const pluginDir = join(home, 'config', 'plugins', name)
  const agentDir = join(pluginDir, 'agents')
  mkdirSync(agentDir, { recursive: true })
  writeIfChanged(join(pluginDir, 'plugin.json'), `${JSON.stringify({ name, version: readPluginVersion() }, null, 2)}\n`)
  const allowed = native ? nativeTools : []
  const body = native
    ? [allowed.length
        ? 'Only use enabled built-ins and the DSH MCP tools offered for this session. Respect DSH approvals and workspace restrictions.'
        : 'Use only the DSH MCP tools offered for this session. DSH manages workspace access and tool approvals.']
    : [
        '<identity>',
        'You are Antigravity, a powerful agentic AI coding assistant designed by the Google DeepMind team working on Advanced Agentic Coding.',
        'You are an interactive CLI tool that helps users with software engineering tasks.',
        '</identity>',
        'Follow the appended system instructions exactly. Act only through the harness tools you are given.',
      ]
  writeIfChanged(join(agentDir, `${name}.md`), [
    '---',
    `name: ${name}`,
    'description: "Primary agent with DSH-managed tools"',
    `tools: ${JSON.stringify(allowed)}`,
    `excludeDefaultComponents: ${!native}`,
    'mainAgent: true',
    ...(native ? ['subagent: false', 'commandExecutionPolicy: "off"'] : []),
    '---',
    ...body,
    '',
  ].join('\n'))
  const reviewFile = join(agentDir, `${REVIEW_AGENT}.md`)
  if (allowed.length) {
    // A reviewer must never inherit tools from the main account's agent.
    writeIfChanged(reviewFile, [
      '---', `name: ${REVIEW_AGENT}`, 'description: "DSH auxiliary requests without tools"',
      'tools: []', 'excludeDefaultComponents: false', 'mainAgent: true',
      'subagent: false', 'commandExecutionPolicy: "off"', '---',
      'Follow the supplied instructions. No tools are available.', '',
    ].join('\n'))
  } else if (native && existsSync(reviewFile)) {
    rmSync(reviewFile)
  }
  syncNativeHooks(pluginDir, allowed)
  syncAcpPermissions(home, allowed)
}

/**
 * Write the isolated Antigravity home: ACP settings, the default CLI project
 * record, completed onboarding state and the selected agent definition.
 * @param home - absolute home directory used as `--gemini-dir`.
 * @param userHome - optional user home override for file-backed token sync.
 * @param engineMode - active ACP engine mode (`'native'` by default).
 * @returns the empty workspace directory used as every session's cwd.
 */
export function prepareHome(
  home: string, userHome: string = homedir(), engineMode: EngineMode = 'native',
  nativeTools: readonly string[] = NATIVE_TOOL_NAMES, managedWindow = false,
): string {
  const appData = join(home, 'agy')
  mkdirSync(join(appData, 'conversations'), { recursive: true })
  mkdirSync(join(home, 'antigravity', 'conversations'), { recursive: true })
  syncOAuthToken(home, userHome)
  const hostUseAiCredits = readHostUseAiCredits(userHome)
  seedHostAiCreditsConfig(join(home, 'config', 'config.json'), hostUseAiCredits)
  seedCliSettingsFile(join(appData, 'settings.json'), userHome, hostUseAiCredits, managedWindow)
  syncBridgeAgent(home, engineMode, nativeTools)
  const defaultCliAppData = join(home, 'antigravity-cli')
  mkdirSync(defaultCliAppData, { recursive: true })
  seedCliSettingsFile(join(defaultCliAppData, 'settings.json'), userHome, hostUseAiCredits)
  seedDefaultCliProject(join(home, 'config', 'projects', `${DEFAULT_CLI_PROJECT_ID}.json`))
  seedOnboardingFile(join(appData, 'cache', 'onboarding.json'))
  seedOnboardingFile(join(defaultCliAppData, 'cache', 'onboarding.json'))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  return workspace
}

/** Project id `agy` resolves for every CLI conversation that names no project. */
export const DEFAULT_CLI_PROJECT_ID = 'default-cli-project'
/** Onboarding state seeded into both isolated app-data directories. */
export const SEEDED_ONBOARDING = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true } as const

/**
 * Seed the default CLI project record that `agy` reads on every step; a missing
 * file logs `project_store_get_file_missing`. A valid record already on disk is
 * kept, because `agy` owns its `projectResources`.
 */
function seedDefaultCliProject(projectPath: string): void {
  if (readJson(projectPath).id === DEFAULT_CLI_PROJECT_ID) return
  mkdirSync(dirname(projectPath), { recursive: true })
  writeFileSync(projectPath, `${JSON.stringify({ id: DEFAULT_CLI_PROJECT_ID, name: 'CLI Project', projectResources: {} }, null, 2)}\n`)
}

/** Mark onboarding complete so the isolated CLI never waits on its interactive onboarding flow. */
function seedOnboardingFile(onboardingPath: string): void {
  const existing = readJson(onboardingPath)
  if (existing.consumerOnboardingComplete === true && existing.onboardingComplete === true) return
  mkdirSync(dirname(onboardingPath), { recursive: true })
  writeFileSync(onboardingPath, `${JSON.stringify({
    ...existing,
    consumerOnboardingComplete: true,
    enterpriseOnboardingComplete: typeof existing.enterpriseOnboardingComplete === 'boolean'
      ? existing.enterpriseOnboardingComplete
      : SEEDED_ONBOARDING.enterpriseOnboardingComplete,
    onboardingComplete: true,
  })}\n`)
}

function readHostUseAiCredits(userHome: string): boolean | undefined {
  const hostConfig = readJson(join(userHome, '.gemini', 'config', 'config.json'))
  const userSettings = hostConfig.userSettings
  if (userSettings !== null && typeof userSettings === 'object' && !Array.isArray(userSettings)) {
    const flag = (userSettings as Record<string, unknown>).useAiCredits
    if (typeof flag === 'boolean') return flag
  }
  return undefined
}

function seedHostAiCreditsConfig(configPath: string, useAiCredits: boolean | undefined): void {
  if (useAiCredits === undefined) return
  const existing = readJson(configPath)
  const rawSettings = existing.userSettings
  const existingSettings = rawSettings !== null && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
    ? rawSettings as Record<string, unknown>
    : {}
  mkdirSync(dirname(configPath), { recursive: true })
  writeIfChanged(
    configPath,
    `${JSON.stringify({
      ...existing,
      userSettings: {
        ...existingSettings,
        useAiCredits,
      },
    }, null, 2)}\n`,
  )
}

// Keep the pre-hook independent of the network and Node startup. agy runs
// commands with sh -c (cmd.exe on Windows). No tool input enters the command.
function syncNativeHooks(pluginDir: string, tools: readonly string[]): void {
  const file = join(pluginDir, 'hooks.json')
  if (!tools.length) {
    if (existsSync(file)) rmSync(file)
    return
  }
  if (tools.some(tool => !NATIVE_TOOL_NAMES.includes(tool))) throw new Error('Invalid Antigravity tool name')
  const matcher = `^(${tools.join('|')})$`
  const forceAsk = process.platform === 'win32'
    ? 'echo {"decision":"force_ask"}'
    : `printf '%s' '{"decision":"force_ask"}'`
  const quote = (path: string) => process.platform === 'win32'
    ? `"${path}"` : "'" + path.replaceAll("'", "'\\''") + "'"
  const script = fileURLToPath(new URL('./native-result.js', import.meta.url))
  const post = `${quote(process.execPath)} ${quote(script)}`
  const handler = (command: string) => [{ matcher, hooks: [{ type: 'command', command, timeout: 5 }] }]
  const hooks = { 'dsh-native-tools': { PreToolUse: handler(forceAsk), PostToolUse: handler(post) } }
  writeIfChanged(file, `${JSON.stringify(hooks, null, 2)}\n`)
}

// Some agy actions can run without an ACP request. Ask for selected operations
// explicitly and deny the rest. Keep pre-existing rules in the isolated home.
function syncAcpPermissions(home: string, tools: readonly string[]): void {
  const file = join(home, 'agy', 'settings.json')
  if (!existsSync(file)) return
  const settings = readJson(file)
  const raw = settings.permissions
  const existing = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {}
  const rules: Record<string, string[]> = {
    read_file: ['read_file'],
    write_file: ['write_file', 'edit_file'],
    command: ['run_command'],
    unsandboxed: [],
    read_url: ['search_web'],
    execute_url: [],
  }
  const marker = join(home, 'agy', '.dsh-permissions.json')
  const previous = readJson(marker)
  // 0.5.0 appended this exact set as a block, before recording ownership.
  // Never remove a partial or individually configured deny list.
  const legacy = Object.keys(rules).map(action => `${action}(*)`)
  if (!existsSync(marker) && Array.isArray(existing.deny)
    && JSON.stringify(existing.deny.slice(-legacy.length)) === JSON.stringify(legacy)) {
    previous.deny = legacy
  }
  const managed: Record<string, string[]> = {}
  const permissions = { ...existing }
  for (const kind of ['deny', 'ask']) {
    const prior = previous[kind]
    const old: unknown[] = Array.isArray(existing[kind]) ? existing[kind] : []
    const retained = new Set(old.filter(v => !Array.isArray(prior) || !prior.includes(v)))
    const add = Object.entries(rules)
      .filter(([, names]) => names.some(name => tools.includes(name)) === (kind === 'ask'))
      .map(([action]) => `${action}(*)`).filter(v => !retained.has(v))
    managed[kind] = add
    if (retained.size || add.length || Array.isArray(existing[kind])) permissions[kind] = [...retained, ...add]
  }
  writeIfChanged(file, `${JSON.stringify({ ...settings, permissions }, null, 2)}\n`)
  writeIfChanged(marker, `${JSON.stringify(managed)}\n`)
}

function seedCliSettingsFile(settingsPath: string, userHome: string, hostUseAiCredits?: boolean, managedWindow = false): void {
  const settings = readJson(settingsPath)
  const hostCliSettings = readJson(join(userHome, '.gemini', 'antigravity-cli', 'settings.json'))
  const rawModel = typeof settings.model === 'string' ? settings.model.trim() : ''
  const model = rawModel.length > 0 && rawModel !== 'Gemini 4 Argon (Medium)' && rawModel !== 'Gemini 4 Argon (High)'
    ? rawModel
    : DEFAULT_SEEDED_MODEL
  const contextWindow = typeof settings.contextWindow === 'string' && settings.contextWindow.trim().length > 0
    ? settings.contextWindow
    : DEFAULT_SEEDED_CONTEXT_WINDOW
  const useG1Credits = typeof settings.useG1Credits === 'boolean'
    ? settings.useG1Credits
    : typeof hostCliSettings.useG1Credits === 'boolean'
      ? hostCliSettings.useG1Credits
      : hostUseAiCredits
  writeIfChanged(
    settingsPath,
    `${JSON.stringify({
      ...settings,
      ...(useG1Credits !== undefined ? { useG1Credits } : {}),
      // Remove the legacy 512K seed when ACP manages its own threshold.
      contextWindow: managedWindow && contextWindow === DEFAULT_SEEDED_CONTEXT_WINDOW ? '' : contextWindow,
      model,
      toolPermission: 'request-review',
      agentMode: '',
    }, null, 2)}\n`,
  )
}

/** The optional cleanup owns only an isolated directory created by this invocation. */
export interface PreparedBinary {
  binary: string
  version: string
  unlock: UnlockState
  cleanup?: () => Promise<void>
}

function unlockFailure(detail: string): UnlockState {
  return { status: 'unknown', applied: false, detail: detail.slice(0, 600) }
}

function commandFailure(action: string, output: CommandOutput): UnlockState {
  const reason = (output.stderr || output.stdout).trim().split('\n').slice(-2).join(' ').trim()
  return unlockFailure(action + ' (exit ' + (output.code ?? 'null') + ') ' + reason)
}

function unlockCommand(script: string, binary: string, options: ResolveBinaryOptions): string[] {
  const args = [...resolvePythonArgv(options), script, '--binary', binary]
  // The optional arm64 environment-variable change is unrelated to window selection.
  if (script === defaultPatchScript()) args.push('--no-env-fix')
  return args
}

/** Read-only probe. Only a successful dry run can attest to the window limit. */
export async function checkUnlock(
  binary: string,
  script: string,
  run: CommandRunner,
  options: ResolveBinaryOptions = {},
): Promise<UnlockState> {
  if (!existsSync(script)) return unlockFailure('Unlock script not found at ' + script)
  const probe = await run([...unlockCommand(script, binary, options), '--dry-run'], 120_000)
  if (probe.code !== 0) return commandFailure('Context unlock check failed', probe)
  if (/all gates already unlocked/i.test(probe.stdout)) {
    return { status: 'unlocked', applied: false, detail: 'Context gates verified on the private copy' }
  }
  if (/dry run complete/i.test(probe.stdout)) {
    return { status: 'locked', applied: false, detail: 'Context gates are still locked' }
  }
  return unlockFailure('Unexpected response from agy-patch.py')
}

/**
 * Prepare one executable shared by the provider's ACP fronts. The system CLI
 * remains available for login, quotas and fallback, even after a partial write.
 */
export async function prepareContextBinary(
  source: string, version: string, enabled: boolean, script: string, run: CommandRunner,
): Promise<PreparedBinary> {
  const original = (unlock: UnlockState): PreparedBinary => ({ binary: source, version, unlock })
  // agy 1.5.32 fixed AGY_CLI_AUTO_COMPACT_OVERRIDE in ACP. Newer builds
  // no longer ship some of the symbols used by the legacy script.
  const official = agyAtLeast(version, [1, 5, 32])
  if (official) return original({ status: 'official', applied: false, detail: 'Using official ACP auto-compaction' })
  if (official === undefined) return original(unlockFailure('Unknown agy version. Using the standard context window.'))
  if (!enabled) return original({ status: 'locked', applied: false, detail: 'Context unlock is off' })
  if (!existsSync(script)) return original(unlockFailure('Unlock script not found at ' + script))

  let directory: string | undefined
  let keep = false
  try {
    const root = await mkdtemp(join(tmpdir(), 'dsh-agy-'))
    directory = root
    const binary = join(root, 'agy' + extname(source))
    await copyFile(source, binary)
    await chmod(binary, 0o700)
    let unlock = await checkUnlock(binary, script, run)
    if (unlock.status === 'locked') {
      const result = await run([...unlockCommand(script, binary, {}), '--in-place', '--no-backup'], 300_000)
      if (result.code !== 0) return original(commandFailure('Context unlock failed', result))
      unlock = await checkUnlock(binary, script, run)
      if (unlock.status === 'unlocked') unlock = { ...unlock, applied: true }
    }
    if (unlock.status !== 'unlocked') return original(unlock)
    await chmod(binary, 0o700)
    const checked = await readVersion(binary, run)
    if (checked === 'unknown' || !checked || checked !== version) {
      return original(unlockFailure('The unlocked agy copy failed its version check'))
    }
    keep = true
    return { binary, version, unlock, cleanup: () => removePrivateCopy(root) }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return original(unlockFailure('Context unlock unavailable. Check Python 3 and temporary storage. ' + reason))
  } finally {
    if (directory && !keep) await removePrivateCopy(directory).catch(() => undefined)
  }
}

async function removePrivateCopy(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
}

/**
 * Read the agy version.
 * @param binary - agy executable.
 * @param run - helper command runner.
 * @returns the version text, or `unknown`.
 */
export async function readVersion(binary: string, run: CommandRunner): Promise<string> {
  try {
    const result = await run([binary, '--version'], 30_000)
    if (result.code !== 0) return 'unknown'
    return (result.stdout.trim() || result.stderr.trim()).split('\n')[0] ?? 'unknown'
  } catch (_versionFailure) {
    // The version is diagnostic only.
    return 'unknown'
  }
}

/** Resolve relative to the module in both src/ and the published lib/. */
export function defaultPatchScript(): string {
  return fileURLToPath(new URL('../tools/agy-patch.py', import.meta.url))
}

/**
 * Reap orphan DSH-spawned Antigravity ACP processes left with `PPID == 1`
 * under isolated DSH homes (`--gemini-dir` roots). Processes referencing
 * `~/.gemini/` or `Antigravity.app` desktop instances are never signalled.
 * @param homes - isolated home root(s) owned by this plugin.
 * @param options - optional platform and process-table overrides for unit tests.
 * @returns count of signalled orphan processes.
 */
export function reapOrphanAntigravityProcesses(
  homes: string | readonly string[],
  options?: {
    platform?: NodeJS.Platform
    listProcesses?: () => string
    killPid?: (pid: number) => void
  },
): number {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32') return 0
  const rawRoots = Array.isArray(homes) ? homes : [homes]
  const roots = new Set<string>()
  for (const raw of rawRoots) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const abs = resolve(raw)
    if (!abs.includes('/.gemini/') && !abs.endsWith('/.gemini')) roots.add(abs)
    try {
      const real = realpathSync(abs)
      if (!real.includes('/.gemini/') && !real.endsWith('/.gemini')) roots.add(real)
    } catch { /* directory may not exist before first run */ }
  }
  if (roots.size === 0) return 0

  let output = ''
  try {
    output = options?.listProcesses
      ? options.listProcesses()
      : execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 2_000 })
  } catch {
    return 0
  }
  const killPid = options?.killPid ?? ((pid: number) => { process.kill(pid, 'SIGTERM') })
  let reaped = 0
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const cmd = match[3] ?? ''
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || ppid !== 1) continue
    if (cmd.includes('/.gemini/') || cmd.includes('Antigravity.app') || cmd.includes('--user-data-dir=')) continue
    const looksLikeAgy = cmd.includes('agy') || cmd.includes('antigravity') || cmd.includes('language_server')
    if (!looksLikeAgy) continue
    let matchesIsolatedRoot = false
    for (const root of roots) {
      if (cmd.includes(root)) {
        matchesIsolatedRoot = true
        break
      }
    }
    if (!matchesIsolatedRoot) continue
    try {
      killPid(pid)
      reaped += 1
    } catch {
      // Process exited between ps and kill.
    }
  }
  return reaped
}

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return
  writeFileSync(path, content)
}

function readJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch (_missingSettings) {
    // A missing or unreadable settings file starts empty.
    return {}
  }
}
