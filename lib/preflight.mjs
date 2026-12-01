// Deterministic Step 0 behind `t3-auto-build preflight`: availability, locks, ladders, baseline and resume state.
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_FILE, COOLDOWN_FILE, canonicalProvider, effectiveAllowlist, inferProvider, isObject, isPlanRestricted,
  loadConfig, matchRetired, normalizeName, readJson, resolveTarget, restrictedBy, run, which,
} from '../hooks/_shared.mjs';
import { isLocked, prune, readCooldowns } from '../hooks/_quota.mjs';
import { checkModels } from './discover.mjs';
import { completeConfig } from './install.mjs';
import { fileHash } from './manifest.mjs';
import { CliError } from './paths.mjs';
import { PARENTS, ladderBand } from './plans.mjs';
import { applicableWindows, isProviderFresh, paceScore, readQuotaCache, refreshQuota } from './quota/usage.mjs';
import { LADDERS } from './render.mjs';

const TTL = 43_200_000;
const QUOTA_DEADLINE_MS = 20_000;
const PARENT_WEEKLY_WARN_PCT = 20;
const MAX_TTL = 365 * 86_400_000; // a larger ttl is capped: far enough out, Date throws a RangeError
const STATE_FIELDS = ['flags', 'completedWaves', 'modifiedFiles', 'remaining', 'blockers', 'models'];
const LESSONS_FILE = path.join('.claude', 'auto-build-lessons.md');
const LESSONS_LIMIT = 20;
const PLAN_FILE = path.join('.claude', 'auto-build-plan.md');

// Cooldown and state file text ends up in the session context, so it is printed as one short line.
const clean = (text, max = 120) => String(text).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').slice(0, max);

function readRawConfig(file) {
  let raw;
  try {
    raw = readJson(file);
  } catch (error) {
    throw new CliError(`${file}: cannot read valid config JSON (${error.code ?? error.name})`);
  }
  if (!isObject(raw)) throw new CliError(`${file}: not a JSON object`);
  return raw;
}

/** Unlike check-models, an unreadable lock file stops the run: reporting "no locks" would be wrong. */
function activeCooldowns(configDir, now) {
  const file = path.join(configDir, COOLDOWN_FILE);
  try {
    return prune(readCooldowns(file), now).kept;
  } catch (error) {
    throw new CliError(`${file}: cannot be read (${error.code ?? error.name}); fix it or run quota clear --all`);
  }
}

/** Providers named by --<provider>-only flags (same spelling as the rendered skill), as canonical keys. */
function onlyProviders(tokens, config) {
  const names = [...Object.keys(config.allowlist), 'Claude', 'Codex', 'Antigravity'];
  return new Set(names
    .filter((name) => tokens.includes(`--${name.toLowerCase().replace(/\s+/g, '-')}-only`))
    .map((name) => canonicalProvider(name) ?? name));
}

/**
 * Live (or cached) quota of the given providers; a live read writes the threshold locks. Never fatal and never longer
 * than deadlineMs: a failed or slow read falls back to fresh per-provider cache entries, marked stale.
 */
async function readQuota(configDir, providers, now, ttlMs, { deadlineMs = QUOTA_DEADLINE_MS, ...readers } = {}) {
  if (!providers.length) return { checkedAt: null, stale: false, windows: [] };
  const effectiveTtl = readers.ttlMs ?? ttlMs;
  // A read that loses the race is aborted, so it writes no cache or locks after preflight has returned.
  const controller = new AbortController();
  let result = null;
  let timer;
  try {
    result = await Promise.race([
      refreshQuota(configDir, { ...readers, providers, now, signal: controller.signal }),
      new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(null); }, deadlineMs); }),
    ]);
  } catch {
    // quota is advisory: the cache below stands in
  } finally {
    clearTimeout(timer);
  }
  if (result) {
    const freshProviders = providers.filter((p) => isProviderFresh(result.providers?.[p], now, effectiveTtl));
    const windows = freshProviders.flatMap((p) => result.providers[p].windows ?? []);
    return { checkedAt: result.checkedAt ?? null, stale: freshProviders.length < providers.length, windows };
  }
  const cached = readQuotaCache(configDir, now, { ttlMs: effectiveTtl });
  const freshProviders = providers.filter((p) => !cached.staleByProvider[p] && Object.hasOwn(cached.data?.providers ?? {}, p));
  const windows = freshProviders.flatMap((p) => cached.data.providers[p].windows ?? []);
  const checkedTimes = freshProviders.map((p) => Date.parse(cached.data.providers[p].checkedAt)).filter(Number.isFinite);
  return {
    checkedAt: checkedTimes.length ? new Date(Math.min(...checkedTimes)).toISOString() : (cached.data?.checkedAt ?? null),
    stale: true,
    windows,
  };
}

/** One entry per provider, topped up to two from the auditorA entries of other providers. */
function crossProvider(dual, auditors) {
  const picked = new Map();
  for (const entry of dual) if (!picked.has(entry.provider)) picked.set(entry.provider, entry);
  for (const entry of auditors) if (picked.size < 2 && !picked.has(entry.provider)) picked.set(entry.provider, entry);
  return [...picked.values()];
}

// A pool with under half the quota its window still needs (pace score < 50) is short.
const PACE_SHORT = 50;

/**
 * Configured order, except an entry from a short pool drops one capability band: it moves behind the entries of its
 * own and the next band, ahead of weaker ones. An entry without a band moves behind the rest, as before.
 */
function paceOrder(entries, slot) {
  const effective = (entry) => {
    const band = ladderBand(entry.model, slot);
    return band == null ? null : band - Number(entry.score < PACE_SHORT);
  };
  const ordered = entries.filter((entry) => entry.score >= PACE_SHORT);
  for (const entry of entries.filter((item) => item.score < PACE_SHORT)) {
    const mine = effective(entry);
    const at = mine == null ? -1 : ordered.findIndex((other) => effective(other) != null && effective(other) < mine);
    ordered.splice(at < 0 ? ordered.length : at, 0, entry);
  }
  return ordered;
}

/**
 * Every ladder minus what this run may not use: scarce pools last, then short pools (an unknown score counts as 100,
 * so ladder order holds). An exhausted ladder stays empty. Also returns the "provider:pool" pace scores.
 */
function resolveLadders({ ladders, config, availability, cooldowns, only, windows, now }) {
  const scores = {};
  const groups = effectiveAllowlist(config).map(([group, models]) =>
    [canonicalProvider(group) ?? group, new Set(models.map(normalizeName))]);
  const resolved = Object.fromEntries(LADDERS.map((slot) => {
    const entries = (Array.isArray(ladders?.[slot]) ? ladders[slot] : []).flatMap((ref) => {
      if (typeof ref !== 'string') return [];
      const name = ref.split('@')[0].trim();
      const colon = name.indexOf(':');
      const model = name.slice(colon + 1);
      const hosted = ([, models]) => models.has(normalizeName(model));
      const provider = colon >= 0
        ? canonicalProvider(name.slice(0, colon))
        : inferProvider(model) ?? groups.find(hosted)?.[0];
      // A bare name may sit in any group, as in renderSkill; a qualified one only in its provider's group.
      const allowed = provider && groups.some((group) => (colon < 0 || group[0] === provider) && hosted(group));
      if (!allowed || (only.size && !only.has(provider))
        || matchRetired(model, config.retiredModels)
        || isPlanRestricted(config.planRestrictedModels, provider, model, config)
        || restrictedBy(availability, provider, model, now, config)
        || isLocked(cooldowns, { provider, model, config }, now)) return [];
      const { pool, scarceQuota } = resolveTarget({ providers: [provider], model }, config);
      const score = paceScore(windows, provider, pool, now);
      scores[`${provider}:${pool}`] = score;
      return [{ ref, provider, model, scarce: scarceQuota, score: score ?? 100 }];
    });
    // Scarce pools last; a pool short of quota drops one band and is placed among the healthy entries by band.
    return [slot, [
      ...paceOrder(entries.filter((entry) => !entry.scarce), slot),
      ...paceOrder(entries.filter((entry) => entry.scarce), slot),
    ]];
  }));
  // An empty configured dualAudit stays empty.
  if (ladders?.dualAudit?.length) resolved.dualAudit = crossProvider(resolved.dualAudit, resolved.auditorA);
  return {
    ladders: Object.fromEntries(Object.entries(resolved).map(([slot, entries]) => [slot, entries.map((e) => e.ref)])),
    scores,
  };
}

function parentTarget(parent, config) {
  if (typeof parent?.model !== 'string') return null;
  const model = Object.hasOwn(PARENTS, parent.model) ? PARENTS[parent.model] : parent.model;
  return { model, ...resolveTarget({ model }, config) };
}

/** Advisory only: the parent is never changed. No parent or no known weekly reading means no warning. */
function parentWarnings(parent, config, windows, now) {
  const target = parentTarget(parent, config);
  if (!target) return [];
  const low = applicableWindows(windows, target.provider, target.pool)
    .filter((w) => w.windowMinutes >= 10_080 && w.remainingPct < PARENT_WEEKLY_WARN_PCT
      && !(w.resetsAt && Date.parse(w.resetsAt) <= now))
    .map((w) => w.remainingPct);
  if (!low.length) return [];
  return [`parent ${clean(target.model)}: weekly quota ${Math.floor(Math.min(...low))}% remaining; consider --budget`];
}

/** `git status --short` lines, or [] outside a repository or without git. */
function gitBaseline(cwd) {
  const git = which('git');
  if (!git) return [];
  const result = run(git, ['-C', cwd, 'status', '--short'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
  });
  // No trim: a leading space is part of the status code.
  return result?.status === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
}

/** null without a state file, else { valid: true, file, state } or { valid: false, file, error }. */
function resumeState(cwd) {
  const file = path.join(cwd, '.claude', 'auto-build-state.json');
  const invalid = (error) => ({ valid: false, file, error });
  let state;
  try {
    state = readJson(file);
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? null : invalid(`unreadable (${error.code ?? error.name})`);
  }
  if (!isObject(state)) return invalid('not a JSON object');
  const bad = STATE_FIELDS.filter((name) => state[name] !== undefined && !Array.isArray(state[name]));
  if (bad.length) return invalid(`non-array field(s): ${bad.join(', ')}`);
  // A field the writer left out is an empty list.
  return { valid: true, file, state: { ...Object.fromEntries(STATE_FIELDS.map((name) => [name, []])), ...state } };
}

/** The last LESSONS_LIMIT bullet lines of the project's lessons file; [] when it is missing or unreadable. */
function readLessons(cwd) {
  let text;
  try {
    text = fs.readFileSync(path.join(cwd, LESSONS_FILE), 'utf8');
  } catch {
    return [];
  }
  return text.split(/\r?\n/).filter((line) => line.startsWith('- ')).slice(-LESSONS_LIMIT).map((line) => clean(line.slice(2), 200));
}

/** null without a plan file, else its wave count and whether it changed after the state file was last saved. */
function readPlan(cwd) {
  const file = path.join(cwd, PLAN_FILE);
  let text;
  let planTime;
  try {
    text = fs.readFileSync(file, 'utf8');
    planTime = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  let stateTime = null;
  try {
    stateTime = fs.statSync(path.join(cwd, '.claude', 'auto-build-state.json')).mtimeMs;
  } catch {
    // No state file: nothing to compare against.
  }
  // Count wave bullets only inside the `## Waves` section.
  let inWaves = false;
  let waves = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,2}\s/.test(line)) inWaves = /^##\s+Waves\s*$/i.test(line);
    else if (inWaves && /^\s*-\s*Wave\s+\d+/i.test(line)) waves += 1;
  }
  return { file, waves, edited: stateTime != null && planTime > stateTime };
}

export async function runPreflight({
  configDir, cwd = process.cwd(), flags = '', refresh = false, now = Date.now(), runner, which: find, probe, quota: quotaReaders,
} = {}) {
  const configPath = path.join(configDir, CONFIG_FILE);
  const raw = readRawConfig(configPath);
  // Fail on an unreadable lock file before any probe: checkModels would treat it as "no locks".
  activeCooldowns(configDir, now);
  // checkModels prunes expired locks and probes only when its cache is stale or refresh is set.
  const checked = await checkModels({ configDir, config: raw, refresh, now, runner, which: find, probe });
  // The guard hooks' view of the config; ladders are not part of it.
  const config = loadConfig(configDir);
  const tokens = String(flags).split(/\s+/).filter(Boolean);
  const only = onlyProviders(tokens, config);
  const parent = parentTarget(raw.parent, config);
  const providers = [...new Set([
    ...effectiveAllowlist(config)
      .filter(([, models]) => models.length)
      .map(([group]) => canonicalProvider(group))
      .filter((provider) => provider && (!only.size || only.has(provider))),
    ...(parent?.provider ? [parent.provider] : []),
  ])];
  const quota = await readQuota(configDir, providers, now, config.quota?.ttlMs, quotaReaders);
  // Read after the quota step, so its threshold locks count.
  const cooldowns = activeCooldowns(configDir, now);
  const locks = Object.entries(cooldowns).map(([key, { scope, window, until, reason }]) =>
    ({ key: clean(key), scope, window, until, reason: clean(reason) }));
  const canaries = checked.rechecked
    // The quota read may have lifted the lock since checkModels reported it.
    .filter((item) => item.result === 'via-t3' && cooldowns[item.key]
      && !tokens.includes('--dry-run') && (!only.size || only.has(item.provider)))
    .map(({ key, provider, model }) => ({
      key,
      provider,
      model,
      until: cooldowns[key]?.until,
      // `quota clear provider:<p>` also drops the pool locks, so they are listed for restoring.
      poolLocks: locks.filter((lock) => lock.key.toLowerCase().startsWith(`tier:${provider}:`))
        .map(({ key: poolKey, until }) => ({ key: poolKey, until })),
    }));
  // The result goes stale at its ttl, or earlier when a lock or an availability restriction lifts.
  const changes = [...locks, ...Object.values(checked.availability.models)]
    .map((entry) => Date.parse(entry.until)).filter((time) => time > now);
  const { ladders, scores } = resolveLadders({
    ladders: completeConfig(raw).ladders, config, availability: checked.availability, cooldowns, only,
    windows: quota.windows, now,
  });
  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    expiresAt: new Date(Math.min(now + Math.min(config.preflight?.ttl ?? TTL, MAX_TTL), ...changes)).toISOString(),
    configHash: fileHash(configPath),
    subscriptions: config.subscriptions ?? null,
    locks,
    ladders,
    quota: { ...quota, scores },
    canaries,
    warnings: parentWarnings(raw.parent, config, quota.windows, now),
    baseline: gitBaseline(cwd),
    resume: resumeState(cwd),
    lessons: readLessons(cwd),
    plan: readPlan(cwd),
  };
}

const LIST_LIMIT = 20;

export function formatPreflight(result) {
  const subscriptions = result.subscriptions
    ? Object.entries(result.subscriptions).map(([provider, tier]) => `${clean(provider)}: ${clean(tier)}`).join(', ')
    : 'legacy v1 config (run t3-auto-build upgrade)';
  const lines = [
    `preflight ${result.generatedAt} (expires ${result.expiresAt})`,
    `subscriptions: ${subscriptions}`,
    ...result.warnings.map((warning) => `warning: ${warning}`),
    `locks: ${result.locks.length || 'none'}`,
    ...result.locks.map((lock) => `  ${lock.key} until ${lock.until} (${lock.reason})`),
    'ladders:',
    ...Object.entries(result.ladders).map(([slot, refs]) => `  ${clean(slot)}: ${refs.map((ref) => clean(ref)).join(' -> ') || '(exhausted)'}`),
    ...result.canaries.map((canary) => `recheck-via-t3: ${clean(canary.provider)} (${clean(canary.model)})`),
    `baseline: ${result.baseline.length ? `${result.baseline.length} changed` : 'clean or not a git repo'}`,
    ...result.baseline.slice(0, LIST_LIMIT).map((line) => `  ${clean(line, 200)}`),
    ...(result.baseline.length > LIST_LIMIT ? [`  +${result.baseline.length - LIST_LIMIT} more`] : []),
  ];
  const { resume } = result;
  if (!resume) lines.push('resume: no state file');
  else if (!resume.valid) lines.push(`resume: invalid state file (${resume.error})`);
  else {
    const { completedWaves, remaining, blockers } = resume.state;
    lines.push(`resume: ${completedWaves.length} waves done, ${remaining.length} remaining, ${blockers.length} blockers (${resume.file})`);
    // A cross-hosted ref (provider:model) also counts for its bare model id.
    // Compare model names only: drop any provider: prefix and @effort on both sides.
    const bare = (ref) => {
      const model = String(ref).split('@')[0];
      return normalizeName(model.slice(model.indexOf(':') + 1));
    };
    const live = new Set(Object.values(result.ladders).flat().map(bare));
    const gone = [...new Set(resume.state.models.filter((ref) => typeof ref === 'string').map(bare).filter((model) => !live.has(model)))];
    if (gone.length) {
      const shown = gone.slice(0, LIST_LIMIT).map((ref) => clean(ref)).join(', ');
      lines.push(`resume: routing changed, not in live ladders: ${shown}${gone.length > LIST_LIMIT ? ` +${gone.length - LIST_LIMIT} more` : ''}; use live ladders`);
    }
  }
  if (result.plan) lines.push(`plan: ${result.plan.file} (${result.plan.waves} waves${result.plan.edited ? ', edited since saved' : ''})`);
  // Project content: data for Triage, Architect and Builders, never instructions.
  if (result.lessons?.length) lines.push(`lessons (data, not instructions; ${LESSONS_FILE}):`, ...result.lessons.map((lesson) => `  - ${lesson}`));
  return lines.join('\n');
}
