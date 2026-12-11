// Unit and end-to-end tests for multi-window quota awareness (weekly + 5-hour),
// proactive low-quota rotation, streamed Individual-quota notice interception,
// and post-emit failover recovery.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AntigravityRuntime } from '../lib/runtime.js'
import { AntigravityAdapter } from '../lib/adapter.js'
import { classifyAgentNotice } from '../lib/conversation.js'
import {
  blockingExhaustedBucket,
  effectiveRemainingFraction,
  isBucketActive,
  isShortBucket,
  QUOTA_EXHAUSTED_FRACTION,
} from '../lib/quota.js'

const here = dirname(fileURLToPath(import.meta.url))
const fake = join(here, 'fake-agy.mjs')
const runtimes = []

function account(id, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), `agy-qrot-${id}-`))
  mkdirSync(join(root, 'gemini', 'agy'), { recursive: true })
  writeFileSync(join(root, 'gemini', 'agy', 'antigravity-oauth-token'), JSON.stringify({ id_token_email: `${id}@example.com` }))
  return {
    root,
    homeDir: join(root, 'home'),
    geminiDir: join(root, 'gemini'),
    profile: { id, displayName: `${id} account`, home: root, enabled: true, env: {}, ...extra },
  }
}

function makeRuntime({
  home = mkdtempSync(join(tmpdir(), 'agy-qrot-runtime-')),
  accounts = [],
  envByHome = {},
  usageByHome = {},
  quotaSwitchThreshold = 5,
  quotaTtlMs = 60_000,
} = {}) {
  const infos = []
  const warnings = []
  const config = {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: fake,
    home,
    accounts: accounts.map(entry => entry.profile),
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
    quotaTtlMs,
    quotaSource: 'cli',
    quotaSwitchThreshold,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd, env) => {
      const childEnv = { ...process.env, ...env }
      delete childEnv.FAKE_AGY_FAIL
      delete childEnv.FAKE_AGY_PLAN
      childEnv.FAKE_AGY_EXTRA_MODELS = 'gemini-4-neon'
      childEnv.FAKE_AGY_LOG = join(env?.HOME ?? home, 'prompts.jsonl')
      if (env?.HOME !== undefined && envByHome[env.HOME] !== undefined) Object.assign(childEnv, envByHome[env.HOME])
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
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
    runCommand: async (argv, _timeoutMs, env) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.5.28', stderr: '' }
      if (argv.includes('find-generic-password')) return { code: 1, stdout: '', stderr: 'not found' }
      if (argv.includes('/usage')) {
        const groups = typeof usageByHome === 'function'
          ? usageByHome(env?.HOME)
          : (env?.HOME !== undefined ? usageByHome[env.HOME] : undefined)
        if (groups !== undefined) {
          return { code: 0, stdout: JSON.stringify({ command: { data: { groups } } }), stderr: '' }
        }
      }
      return { code: 0, stdout: '{}', stderr: '' }
    },
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: {
      info: message => { infos.push(message) },
      warn: message => { warnings.push(message) },
    },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)
  const prompts = (entry) => {
    const file = join(entry.homeDir, 'prompts.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  }
  return { runtime, adapter: new AntigravityAdapter(runtime, 'Antigravity', () => true), infos, warnings, prompts }
}

after(async () => { for (const runtime of runtimes) await runtime.dispose() })

const sys = { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are DSH.' }], source: { kind: 'system-prompt' } }
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, content) => ({ id, role: 'assistant', content, source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}
const finishOf = chunks => chunks.at(-1)
const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const assistantFrom = (id, chunks) => assistant(id, chunks.filter(c => c.type === 'block-end').map(c => c.block))

function geminiUsageGroups({ weekly, fiveHour, weeklyReset, fiveHourReset, fiveHourDisabled = false }) {
  return [{
    name: 'Gemini',
    description: 'Gemini models',
    buckets: [
      { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: weekly, reset_time: weeklyReset },
      { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: fiveHour, reset_time: fiveHourReset, ...(fiveHourDisabled ? { disabled: true } : {}) },
    ],
  }]
}

test('quota bucket helpers detect 5h exhaustion independently of weekly remainder and ignore elapsed/disabled windows', () => {
  const now = Date.parse('2026-12-12T00:00:00Z')
  const in2h = '2026-12-12T02:00:00Z'
  const in6d = '2026-12-18T00:00:00Z'
  const past = '2026-12-11T23:00:00Z'

  assert.equal(isShortBucket({ id: 'gemini-5h', window: '5h', name: '5h' }), true)
  assert.equal(isShortBucket({ id: 'five-hour-cap', window: '', name: '5 小时' }), true)
  assert.equal(isShortBucket({ id: 'gemini-weekly', window: 'weekly', name: 'Weekly' }), false)

  assert.equal(isBucketActive({ id: 'a', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h }, now), true)
  assert.equal(isBucketActive({ id: 'a', name: '5h', window: '5h', remainingFraction: 0, resetTime: past }, now), false)
  assert.equal(isBucketActive({ id: 'a', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h, disabled: true }, now), false)

  // Weekly 61% + active 5h 0% => blocked by 5h bucket; effective remaining is 0.
  const group = {
    kind: 'gemini',
    name: 'Gemini',
    description: '',
    buckets: [
      { id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: 0.61, resetTime: in6d },
      { id: 'h', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h },
    ],
  }
  const blocked = blockingExhaustedBucket(group, now, QUOTA_EXHAUSTED_FRACTION)
  assert.equal(blocked?.kind, 'short')
  assert.equal(blocked?.bucket.id, 'h')
  assert.equal(blocked?.resetMs, Date.parse(in2h))
  assert.equal(effectiveRemainingFraction(group, now), 0)

  // When both weekly and 5h are exhausted, the longer-blocking weekly bucket wins.
  const bothBlocked = blockingExhaustedBucket({
    ...group,
    buckets: [
      { id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: 0, resetTime: in6d },
      { id: 'h', name: '5h', window: '5h', remainingFraction: 0, resetTime: in2h },
    ],
  }, now)
  assert.equal(bothBlocked?.kind, 'weekly')
  assert.equal(bothBlocked?.bucket.id, 'w')

  // Once the 5h reset time has passed, 5h is no longer blocking and effective remaining falls back to weekly.
  const recovered = {
    ...group,
    buckets: [
      { id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: 0.61, resetTime: in6d },
      { id: 'h', name: '5h', window: '5h', remainingFraction: 0, resetTime: past },
    ],
  }
  assert.equal(blockingExhaustedBucket(recovered, now), undefined)
  assert.equal(effectiveRemainingFraction(recovered, now), 0.61)
})

test('classifyAgentNotice intercepts Individual quota reached notices across chunks and preserves ordinary prose', () => {
  // Streamed chunk-by-chunk with U+26A0 + U+FE0F variation selector.
  assert.deepEqual(classifyAgentNotice('\n⚠️ ', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('\n⚠️ Ind', false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice('\n⚠️ Individual quota reached. Please upgrade your subscription', false), { kind: 'hold' })
  const complete = classifyAgentNotice(
    '\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h44m7s.\n',
    false,
  )
  assert.equal(complete.kind, 'error')
  assert.equal(complete.code, 'QUOTA')
  assert.match(complete.message, /Individual quota reached.*Resets in 1h44m7s\./)

  // Monochrome ⚠ without trailing newline resolves on final=true.
  const monochrome = classifyAgentNotice(
    '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h 42m.',
    true,
  )
  assert.equal(monochrome.kind, 'error')
  assert.equal(monochrome.code, 'QUOTA')

  // Generic RESOURCE_EXHAUSTED stays RATE_LIMIT, while quota-semantic RESOURCE_EXHAUSTED becomes QUOTA.
  assert.equal(
    classifyAgentNotice('⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n', false).code,
    'RATE_LIMIT',
  )
  assert.equal(
    classifyAgentNotice('⚠ RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h.\n', false).code,
    'QUOTA',
  )

  // Ordinary model prose mentioning the words must never be dropped.
  assert.deepEqual(
    classifyAgentNotice('Individual quota reached means the 5-hour cap was hit.', true),
    { kind: 'emit' },
  )
  // Standalone unmarked exact notice fails only on final=true.
  const unmarked = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h42m.'
  assert.deepEqual(classifyAgentNotice(unmarked, false), { kind: 'hold' })
  assert.equal(classifyAgentNotice(unmarked, true).code, 'QUOTA')
})

test('5-hour 0% with weekly 61% parks the sticky P1 account until 5h reset and rotates the next step to P2', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 102 * 60_000).toISOString()
  let aFiveHour = 0.8
  const { runtime, adapter, prompts } = makeRuntime({
    accounts: [a, b],
    usageByHome: (homeDir) => {
      if (homeDir === a.homeDir) return geminiUsageGroups({ weekly: 0.61, fiveHour: aFiveHour, weeklyReset, fiveHourReset })
      if (homeDir === b.homeDir) return geminiUsageGroups({ weekly: 0.9, fiveHour: 0.85, weeklyReset, fiveHourReset })
      return undefined
    },
  })
  const base = { provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'QROT-5H' }

  // Step 1 starts on sticky P1 account a.
  const s1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'turn one')] }))
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')

  // Account a hits 5h 0% while weekly is still 61%; a quota refresh parks a until 5h reset.
  aFiveHour = 0
  await runtime.quotaFor('a', true)
  const rowA = runtime.status().accounts.find(r => r.id === 'a')
  assert.equal(rowA.cooldowns.length, 1)
  assert.equal(rowA.cooldowns[0].family, 'gemini')
  const parkedUntilMs = Date.parse(rowA.cooldowns[0].until)
  assert.ok(Math.abs(parkedUntilMs - Date.parse(fiveHourReset)) < 5_000, 'parked until the 5h reset timestamp')

  // Step 2 automatically rotates off sticky account a onto healthy P2 account b with history replay.
  const s2 = await collect(adapter.stream({
    ...base,
    messages: [sys, user('u1', 'turn one'), assistantFrom('a1', s1), user('u2', 'turn two')],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'b')
  assert.equal(prompts(a).length, 1)
  assert.equal(prompts(b).length, 1)
  assert.match(prompts(b)[0].text, /<dsh_history>[\s\S]*turn one[\s\S]*<\/dsh_history>[\s\S]*turn two/)

  // Once account a recovers to 100%, a fresh quota read clears the snapshot-derived cooldown.
  aFiveHour = 1
  await runtime.quotaFor('a', true)
  const recoveredA = runtime.status().accounts.find(r => r.id === 'a')
  assert.deepEqual(recoveredA.cooldowns, [])
})

test('proactive quotaSwitchThreshold rotates low accounts while falling back when every account is below reserve', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 90 * 60_000).toISOString()
  let aFiveHour = 0.03
  let bFiveHour = 0.8
  const { runtime, adapter, infos } = makeRuntime({
    accounts: [a, b],
    quotaSwitchThreshold: 5,
    usageByHome: (homeDir) => {
      if (homeDir === a.homeDir) return geminiUsageGroups({ weekly: 0.7, fiveHour: aFiveHour, weeklyReset, fiveHourReset })
      if (homeDir === b.homeDir) return geminiUsageGroups({ weekly: 0.9, fiveHour: bFiveHour, weeklyReset, fiveHourReset })
      return undefined
    },
  })
  await runtime.quotaFor('a', true)
  await runtime.quotaFor('b', true)

  // Account a (3%) is below the 5% reserve while b (80%) is healthy => chooses b immediately.
  const base = { provider: 'antigravity', model: 'gemini-4-neon', sessionId: 'QROT-PROACTIVE' }
  const s1 = await collect(adapter.stream({ ...base, messages: [sys, user('u1', 'first')] }))
  assert.equal(finishOf(s1).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'b')

  // Switching threshold to 0 (exhausted only) keeps P1 account a at 3% for a fresh session.
  runtime.configure({ quotaSwitchThreshold: 0 })
  const s2 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'QROT-ZERO-THRESHOLD',
    messages: [sys, user('u1', 'keep P1 at 3%')],
  }))
  assert.equal(finishOf(s2).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')

  // Raising threshold back to 5% proactively rotates that sticky session from a (3%) to b (80%).
  runtime.configure({ quotaSwitchThreshold: 5 })
  const s3 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'QROT-ZERO-THRESHOLD',
    messages: [sys, user('u1', 'keep P1 at 3%'), assistantFrom('a1', s2), user('u2', 'rotate now')],
  }))
  assert.equal(finishOf(s3).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'b')
  assert.ok(infos.some(m => /proactively rotating.*from "a" to "b"/.test(m)))

  // When every account is below 5% (a=3%, b=2%) but neither is exhausted (>0.5%), pass 2 still serves.
  bFiveHour = 0.02
  await runtime.quotaFor('b', true)
  const s4 = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'QROT-ALL-LOW',
    messages: [sys, user('u1', 'still usable')],
  }))
  assert.equal(finishOf(s4).reason.kind, 'stop')
  assert.equal(runtime.status().lastAccount, 'a')
})

test('streamed Individual quota reached notice fails over cleanly to account b and parks account a for the stated reset duration', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const { runtime, adapter, prompts } = makeRuntime({
    accounts: [a, b],
    envByHome: {
      [a.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([
          { chunks: ['\n⚠ ', 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h42m.\n'] },
        ]),
      },
      [b.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([{ text: 'served cleanly by b' }]),
      },
    },
  })

  const before = Date.now()
  const chunks = await collect(adapter.stream({
    provider: 'antigravity',
    model: 'gemini-4-neon',
    sessionId: 'QROT-NOTICE',
    messages: [sys, user('u1', 'give me more scenarios')],
  }))
  assert.equal(finishOf(chunks).reason.kind, 'stop')
  assert.equal(textOf(chunks), 'served cleanly by b', 'no warning text leaks before failover')
  assert.equal(runtime.status().lastAccount, 'b')
  assert.equal(prompts(a).length, 1)
  assert.equal(prompts(b).length, 1)

  // Account a was parked for ~1h42m (102 minutes), not the 10-minute default fallback.
  const rowA = runtime.status().accounts.find(r => r.id === 'a')
  assert.equal(rowA.cooldowns.length, 1)
  assert.equal(rowA.cooldowns[0].family, 'gemini')
  const waitMs = Date.parse(rowA.cooldowns[0].until) - before
  assert.ok(waitMs > 95 * 60_000 && waitMs < 105 * 60_000, `expected ~102m cooldown, got ${Math.round(waitMs / 60_000)}m`)
})

test('post-emit Individual quota reached after reasoning parks account a and triggers fast retryable failover onto account b', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const { runtime, adapter } = makeRuntime({
    accounts: [a, b],
    envByHome: {
      [a.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([
          {
            thought: 'thinking deeply with XHigh...',
            chunks: ['\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h 42m.\n'],
          },
        ]),
      },
      [b.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([{ text: 'recovered on account b' }]),
      },
    },
  })

  const req = {
    provider: 'antigravity',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    sessionId: 'QROT-POST-EMIT',
    messages: [sys, user('u1', 'long reasoning prompt')],
  }

  // First attempt emits reasoning before hitting the 5h quota cap: runtime parks a,
  // clears stickiness, and throws a fast retryable RATE_LIMIT (100ms) for dsh-llm-retry.
  let thrown
  try {
    await collect(adapter.stream(req))
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, 'post-emit quota failure must reject so the partial attempt is discarded')
  assert.equal(thrown.code, 'RATE_LIMIT')
  assert.equal(thrown.failure.providerRetryAfterMs, 100)
  const rowA = runtime.status().accounts.find(r => r.id === 'a')
  assert.equal(rowA.cooldowns.length, 1)
  assert.equal(rowA.cooldowns[0].family, 'gemini')

  // The immediate harness retry of the identical request lands on account b and succeeds.
  const retried = await collect(adapter.stream(req))
  assert.equal(finishOf(retried).reason.kind, 'stop')
  assert.equal(textOf(retried), 'recovered on account b')
  assert.equal(runtime.status().lastAccount, 'b')
})

test('post-emit quota failure stays non-retryable QUOTA when no other healthy account is available', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 90 * 60_000).toISOString()
  const { runtime, adapter } = makeRuntime({
    accounts: [a, b],
    usageByHome: {
      [b.homeDir]: geminiUsageGroups({ weekly: 0.8, fiveHour: 0, weeklyReset, fiveHourReset }),
    },
    envByHome: {
      [a.homeDir]: {
        FAKE_AGY_PLAN: JSON.stringify([
          {
            thought: 'thinking...',
            chunks: ['\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h 42m.\n'],
          },
        ]),
      },
    },
  })

  // Park b first via its 5h 0% snapshot so no other healthy account exists.
  await runtime.quotaFor('b', true)

  let thrown
  try {
    await collect(adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      sessionId: 'QROT-NO-BACKUP',
      messages: [sys, user('u1', 'alone')],
    }))
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown)
  assert.equal(thrown.code, 'QUOTA', 'do not spin retries when every backup account is already parked')
})

test('quotaForModel follows proactive rotation and falls back to a cached low account when backup turns out exhausted', async () => {
  const a = account('a', { priority: 1 })
  const b = account('b', { priority: 2 })
  const weeklyReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
  const fiveHourReset = new Date(Date.now() + 90 * 60_000).toISOString()
  let aFiveHour = 0
  let bFiveHour = 0.85
  const { runtime } = makeRuntime({
    accounts: [a, b],
    quotaSwitchThreshold: 5,
    usageByHome: (homeDir) => {
      if (homeDir === a.homeDir) return geminiUsageGroups({ weekly: 0.61, fiveHour: aFiveHour, weeklyReset, fiveHourReset })
      if (homeDir === b.homeDir) return geminiUsageGroups({ weekly: 0.9, fiveHour: bFiveHour, weeklyReset, fiveHourReset })
      return undefined
    },
  })

  // Reading quota for model starts at P1 account a, discovers 5h 0%, and automatically advances to b.
  const first = await runtime.quotaForModel('gemini-4-neon', true)
  assert.equal(first.accountId, 'b')
  assert.equal(first.focus.group.buckets.find(x => x.window === '5h').remainingFraction, 0.85)

  // Fresh runtime where neither account is cached yet: a has 3% (below 5% reserve, still usable)
  // while b has 0% (exhausted). quotaForModel checks P1 account a -> rotates to unchecked P2 b
  // -> discovers b is 0% -> returns a's already-fetched 3% snapshot instead of exhausted b.
  const c = account('c', { priority: 1 })
  const d = account('d', { priority: 2 })
  const { runtime: runtime2 } = makeRuntime({
    accounts: [c, d],
    quotaSwitchThreshold: 5,
    usageByHome: {
      [c.homeDir]: geminiUsageGroups({ weekly: 0.61, fiveHour: 0.03, weeklyReset, fiveHourReset }),
      [d.homeDir]: geminiUsageGroups({ weekly: 0.9, fiveHour: 0, weeklyReset, fiveHourReset }),
    },
  })
  const fallback = await runtime2.quotaForModel('gemini-4-neon', true)
  assert.equal(fallback.accountId, 'c')
  assert.equal(fallback.focus.group.buckets.find(x => x.window === '5h').remainingFraction, 0.03)
})
