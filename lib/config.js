/**
 * Plugin configuration. Fields marked volatile are live settings: the Web
 * settings surface edits them through the profile patch and the next request
 * reads the new value without restarting the plugin.
 * @module dsh-llm-antigravity-acp/config
 */
import z from '@deepseek-ai/schemastery';
import { ACCEPTED_NATIVE_EXCLUSIONS } from "./native-tools.js";
import { DEFAULT_FAST_DECODE_WALL_TPS } from "./usage-db.js";
/** Reasoning effort ids accepted by the Antigravity ACP `thought_level` option. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/**
 * What the route-health fingerprint may do with a Gemini 4 flagship (Hydrogen,
 * Neon, Carbon, or Argon) step it flags:
 * - `observe`: record and display the verdict only; never refuse an answer or a tool call.
 * - `truncation`: refuse and re-answer only when the billed input was cut to the
 *   128K ceiling (`context_truncated`), the one signal that proves the model did
 *   not see the request; speed, cache-granularity, and shallow-thought signals
 *   are recorded only.
 * - `legacy`: refuse and re-answer on any degraded verdict (128K truncation, or
 *   two distinct signals on one step), the
 *   behavior before 0.4.1.
 */
export const DEGRADE_ACTIONS = ['observe', 'truncation', 'legacy'];
/**
 * How the plugin runs the Antigravity ACP agent:
 * - `bridge`: launch `agy acp --agent dsh-bridge`, disabling built-in tools and
 *   identity so DSH owns the system prompt and every tool call.
 * - `native`: launch `agy acp --agent dsh-native` with Antigravity's default
 *   prompt components and session working directory. Built-ins are enabled unless explicitly excluded.
 */
export const ENGINE_MODES = ['bridge', 'native'];
export function parseNativePromptMode(value) {
    if (typeof value === 'boolean' || value === 'user' || value === 'tool')
        return value;
    throw new TypeError('Invalid antigravity nativeAppendSystem');
}
/**
 * How plan quota and account metadata are queried:
 * - `cli`: run `agy -p /usage --output-format json` only, without reading or
 *   replaying OAuth tokens outside the official CLI.
 * - `cloudcode`: read stored OAuth tokens directly against Cloud Code PA
 *   (`loadCodeAssist`, `retrieveUserQuotaSummary`, `fetchAvailableModels`).
 */
export const QUOTA_SOURCES = ['cli', 'cloudcode'];
/** Default proactive rotation threshold, in percent of remaining quota. */
export const DEFAULT_QUOTA_SWITCH_THRESHOLD = 5;
function maybeVolatile(schema) {
    const candidate = schema;
    return typeof candidate.volatile === 'function' ? candidate.volatile() : schema;
}
/** Configuration schema. */
export const Config = z.object({
    provider: z.string().default('antigravity'),
    displayName: maybeVolatile(z.string().default('Antigravity')),
    modelDisplayNames: maybeVolatile(z.dict(z.string()).default({})),
    command: z.string().default(''),
    home: z.string().default(''),
    contextWindow: maybeVolatile(z.number().step(1).min(0).default(0)),
    accounts: maybeVolatile(z.array(z.object({
        id: z.string().default(''),
        displayName: z.string().default(''),
        home: z.string().default(''),
        enabled: z.boolean().default(true),
        env: z.dict(z.string()).default({}),
        contextWindow: z.number().step(1).min(0).max(1_048_576).default(0),
        system: z.boolean().default(false),
        visibleModels: z.array(z.string()).default([]),
        priority: z.number().step(1).min(1).max(999).default(1),
        weight: z.number().step(1).min(1).max(100).default(1),
    })).default([])),
    configVersion: maybeVolatile(z.number().step(1).min(0).default(0)),
    visibleModels: maybeVolatile(z.array(z.string()).default([])),
    defaultEffort: maybeVolatile(z.union(EFFORTS).default('high')),
    autoPatch: maybeVolatile(z.boolean().default(false)),
    patchScript: z.string().default(''),
    maxLiveSessions: z.number().step(1).min(1).max(64).default(16),
    idleSessionTtlMs: z.number().step(1).min(10_000).default(480_000),
    subagentSessionTtlMs: z.number().step(1).min(5_000).default(45_000),
    idleProcessTtlMs: z.number().step(1).min(10_000).default(180_000),
    parkSettleMs: z.number().step(1).min(0).max(5_000).default(250),
    coldSwitchSettleMs: z.number().step(1).min(0).max(2_000).default(80),
    keepAliveMs: z.number().step(1).min(1_000).default(15_000),
    relayAfterMs: z.number().step(1).min(5_000).max(165_000).default(85_000),
    longDecodeContinuations: maybeVolatile(z.number().step(1).min(0).max(16).default(3)),
    warmup: z.boolean().default(true),
    quotaTtlMs: z.number().step(1).min(5_000).default(120_000),
    degradeAction: maybeVolatile(z.union(DEGRADE_ACTIONS).default('truncation')),
    fastDecodeWallTps: maybeVolatile(z.object({
        hydrogen: z.number().min(0).default(DEFAULT_FAST_DECODE_WALL_TPS.hydrogen),
        neon: z.number().min(0).default(DEFAULT_FAST_DECODE_WALL_TPS.neon),
        carbon: z.number().min(0).default(DEFAULT_FAST_DECODE_WALL_TPS.carbon),
        argon: z.number().min(0).default(DEFAULT_FAST_DECODE_WALL_TPS.argon),
    }).default({})),
    engineMode: maybeVolatile(z.union(ENGINE_MODES).default('native')),
    nativeAppendSystem: maybeVolatile(z.union([z.boolean(), z.const('user'), z.const('tool')]).default(false)),
    nativeExcludedTools: maybeVolatile(z.array(z.union(ACCEPTED_NATIVE_EXCLUSIONS)).default([])),
    promptCloak: maybeVolatile(z.boolean().default(true)),
    quotaSource: maybeVolatile(z.union(QUOTA_SOURCES).default('cli')),
    quotaSwitchThreshold: maybeVolatile(z.number().step(1).min(0).max(50).default(DEFAULT_QUOTA_SWITCH_THRESHOLD)),
    // The published schemastery declarations type `.volatile()` fields as plain values.
});
/**
 * Read the current value of one possibly-volatile field.
 * @param value - plain value or volatile reference.
 * @returns the current value.
 */
export function current(value) {
    if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
        return value.get();
    }
    return value;
}
/**
 * Narrow an arbitrary effort id to an Antigravity effort.
 * @param value - requested effort id.
 * @returns the effort, or undefined when Antigravity does not offer it.
 */
export function asEffort(value) {
    return EFFORTS.includes(value ?? '') ? value : undefined;
}
/**
 * Narrow an arbitrary id to a route-health intervention level.
 * @param value - requested level id.
 * @returns the level, or undefined when it is not one of {@link DEGRADE_ACTIONS}.
 */
export function asDegradeAction(value) {
    return typeof value === 'string' && DEGRADE_ACTIONS.includes(value) ? value : undefined;
}
/**
 * Narrow an arbitrary id to an Antigravity ACP engine mode.
 * @param value - requested engine mode id.
 * @returns the engine mode, or undefined when it is not one of {@link ENGINE_MODES}.
 */
export function asEngineMode(value) {
    return typeof value === 'string' && ENGINE_MODES.includes(value) ? value : undefined;
}
/**
 * Narrow an arbitrary id to a quota query source.
 * @param value - requested quota source id.
 * @returns the quota source, or undefined when it is not one of {@link QUOTA_SOURCES}.
 */
export function asQuotaSource(value) {
    return typeof value === 'string' && QUOTA_SOURCES.includes(value) ? value : undefined;
}
/**
 * Narrow an arbitrary value to the proactive quota rotation threshold.
 * @param value - requested percent.
 * @returns the integer percent in `0..50`, or undefined when it is not.
 */
export function asQuotaSwitchThreshold(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 50 ? value : undefined;
}
