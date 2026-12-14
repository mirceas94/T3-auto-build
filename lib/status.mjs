// Unified read-only operational summary behind `t3-auto-build status`. Node >=22, node:* only.
import fs from 'node:fs';
import path from 'node:path';
import {
  AVAILABILITY_FILE, CONFIG_FILE, COOLDOWN_FILE, GUARD_LOG_FILE, GUARD_SEEN_FILE, LEDGER_FILE, QUOTA_FILE,
  isObject, parseJson, readAvailability, readJson,
} from '../hooks/_shared.mjs';
import { prune, readCooldowns } from '../hooks/_quota.mjs';
import { readManifest } from './manifest.mjs';
import { PACKAGE_VERSION, safePath } from './paths.mjs';
import { applyRepoPolicy, loadRepoPolicy, summarizePolicy } from './policy.mjs';
import { countdown } from './quota.mjs';
import { readQuotaCache, refreshQuota } from './quota/usage.mjs';
import { listLessons, listRuns } from './runs.mjs';
import { summarizeStats } from './telemetry.mjs';

const DAY = 86_400_000;
const STATS_DAYS = 30;
const GUARD_LOG_DAYS = 7;
const GUARD_RECENT_LIMIT = 5;
const HEALTH_MIN_DISPATCHES = 5;
const HEALTH_WARN_RATE = 0.5;
const STATE_FIELDS = ['flags', 'completedWaves', 'modifiedFiles', 'remaining', 'blockers', 'models'];

const clean = (text, max = 120) => String(text ?? '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max);

function readConfigSafe(configDir) {
  const file = safePath(configDir, CONFIG_FILE);
  if (!file) return { config: null, error: `${CONFIG_FILE} is a symlink or unsafe path` };
  if (!fs.existsSync(file)) return { config: null, error: null };
  try {
    const parsed = readJson(file);
    return isObject(parsed) ? { config: parsed, error: null } : { config: null, error: `${CONFIG_FILE} is not a JSON object` };
  } catch (error) {
    return { config: null, error: `${CONFIG_FILE} cannot be read (${error.code ?? error.name})` };
  }
}

function readLocksSafe(configDir, now) {
  const file = safePath(configDir, COOLDOWN_FILE);
  if (!file) return { locks: [], error: `${COOLDOWN_FILE} is a symlink or unsafe path` };
  try {
    const { kept } = prune(readCooldowns(file, () => {}), now);
    const locks = Object.entries(kept).map(([key, entry]) => {
      const remainingMs = Math.max(0, Date.parse(entry.until) - now);
      return {
        key: clean(key),
        scope: entry.scope,
        window: entry.window,
        until: entry.until,
        remainingMs,
        countdown: countdown(remainingMs),
        reason: clean(entry.reason),
        source: entry.source ?? null,
      };
    });
    return { locks, error: null };
  } catch (error) {
    return { locks: [], error: `${COOLDOWN_FILE} cannot be read (${error.code ?? error.name})` };
  }
}

function readGuardStatusSafe(configDir, now) {
  const result = {
    observed: false,
    lastSeenAt: null,
    ageHours: null,
    event: null,
    windowDays: GUARD_LOG_DAYS,
    blocks7d: 0,
    byRule: {},
    recent: [],
    error: null,
  };
  const seenFile = safePath(configDir, GUARD_SEEN_FILE);
  if (!seenFile) {
    result.error = `${GUARD_SEEN_FILE} is a symlink or unsafe path`;
  } else if (fs.existsSync(seenFile)) {
    try {
      const stat = fs.lstatSync(seenFile, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) {
        const parsed = readJson(seenFile);
        const ts = isObject(parsed) ? Date.parse(parsed.lastSeenAt) : Number.NaN;
        if (Number.isFinite(ts)) {
          result.observed = true;
          result.lastSeenAt = new Date(ts).toISOString();
          result.ageHours = Number((Math.max(0, now - ts) / 3_600_000).toFixed(1));
          result.event = typeof parsed.event === 'string' ? clean(parsed.event, 40) : null;
        } else {
          result.error = `${GUARD_SEEN_FILE} is malformed`;
        }
      }
    } catch (error) {
      result.error = `${GUARD_SEEN_FILE} cannot be read (${error.code ?? error.name})`;
    }
  }

  const since = now - GUARD_LOG_DAYS * DAY;
  const entries = [];
  for (const name of [`${GUARD_LOG_FILE}.1`, GUARD_LOG_FILE]) {
    const file = safePath(configDir, name);
    if (!file) {
      result.error ??= `${name} is a symlink or unsafe path`;
      continue;
    }
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let item;
        try {
          item = parseJson(line);
        } catch {
          continue;
        }
        const ts = isObject(item) ? Date.parse(item.ts) : Number.NaN;
        if (!Number.isFinite(ts) || ts < since) continue;
        const rule = typeof item.rule === 'string' && item.rule.trim() ? clean(item.rule, 40) : 'safety';
        entries.push({
          ts: new Date(ts).toISOString(),
          event: typeof item.event === 'string' ? clean(item.event, 40) : 'PreToolUse',
          tool: typeof item.tool === 'string' ? clean(item.tool, 60) : '',
          rule,
          reason: clean(item.reason ?? '', 160),
        });
      }
    } catch (error) {
      result.error ??= `${name} cannot be read (${error.code ?? error.name})`;
    }
  }
  const counts = new Map();
  for (const entry of entries) counts.set(entry.rule, (counts.get(entry.rule) ?? 0) + 1);
  result.blocks7d = entries.length;
  result.byRule = Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  result.recent = entries.slice(-GUARD_RECENT_LIMIT).reverse();
  return result;
}

function readAvailabilitySafe(configDir, now) {
  const file = safePath(configDir, AVAILABILITY_FILE);
  if (!file) return { present: false, stale: true, error: `${AVAILABILITY_FILE} is a symlink or unsafe path` };
  const { data, stale } = readAvailability(file, now);
  if (!data) {
    return {
      present: fs.existsSync(file),
      stale: true,
      checkedAt: null,
      ageHours: null,
      modelsCount: 0,
      restrictedCount: 0,
      discoveredCount: 0,
      missingConfiguredCount: 0,
      error: fs.existsSync(file) ? `${AVAILABILITY_FILE} is malformed` : null,
    };
  }
  const models = (isObject(data.models) ? Object.values(data.models) : []).filter((entry) => {
    if (!isObject(entry)) return false;
    if (entry.until === undefined || entry.until === null) return true;
    const until = Date.parse(entry.until);
    return Number.isNaN(until) || until > now;
  });
  const restrictedCount = models.filter((m) => ['unavailable', 'plan-restricted', 'rate-limited'].includes(m.status)).length;
  const ageMs = Math.max(0, now - Date.parse(data.checkedAt));
  return {
    present: true,
    stale,
    checkedAt: data.checkedAt ?? null,
    ageHours: Number.isFinite(ageMs) ? Number((ageMs / 3_600_000).toFixed(1)) : null,
    modelsCount: models.length,
    restrictedCount,
    discoveredCount: Array.isArray(data.discoveredNew) ? data.discoveredNew.length : 0,
    missingConfiguredCount: Array.isArray(data.missingConfigured) ? data.missingConfigured.length : 0,
    error: null,
  };
}

function readProjectSafe(cwd, globalMaxParallelBuilders = null) {
  const result = {
    cwd,
    activeRun: { hasState: false, hasPlan: false, remaining: null, valid: true },
    savedRunsCount: 0,
    savedRuns: [],
    lessonsCount: 0,
    policy: null,
    error: null,
  };
  try {
    const root = fs.realpathSync(cwd);
    const claude = path.join(root, '.claude');
    const claudeStat = fs.lstatSync(claude, { throwIfNoEntry: false });
    if (claudeStat && !claudeStat.isSymbolicLink() && claudeStat.isDirectory() && fs.realpathSync(claude) === claude) {
      const stateFile = path.join(claude, 'auto-build-state.json');
      const stateStat = fs.lstatSync(stateFile, { throwIfNoEntry: false });
      if (stateStat && !stateStat.isSymbolicLink() && stateStat.isFile() && fs.realpathSync(stateFile) === stateFile) {
        result.activeRun.hasState = true;
        try {
          const parsed = readJson(stateFile);
          const badFields = !isObject(parsed)
            || STATE_FIELDS.some((name) => parsed[name] !== undefined && !Array.isArray(parsed[name]));
          if (badFields) result.activeRun.valid = false;
          else if (Array.isArray(parsed.remaining)) result.activeRun.remaining = parsed.remaining.length;
        } catch {
          result.activeRun.valid = false;
        }
      }
      const planFile = path.join(claude, 'auto-build-plan.md');
      const planStat = fs.lstatSync(planFile, { throwIfNoEntry: false });
      if (planStat && !planStat.isSymbolicLink() && planStat.isFile() && fs.realpathSync(planFile) === planFile) {
        result.activeRun.hasPlan = true;
      }
    }
    const runs = listRuns({ cwd }).runs;
    result.savedRuns = runs;
    result.savedRunsCount = runs.length;
    result.lessonsCount = listLessons({ cwd }).lessons.length;
  } catch (error) {
    result.error = error.message;
  }

  const loadedPolicy = loadRepoPolicy(cwd);
  if (loadedPolicy.present) {
    result.policy = loadedPolicy.valid
      ? { valid: true, summary: summarizePolicy(applyRepoPolicy(loadedPolicy.policy, { globalMaxParallelBuilders })) }
      : { valid: false, errors: loadedPolicy.errors };
  }
  return result;
}

/**
 * Computes advisory-only health warnings from the last `days` of rotated `.1` + current ledger entries.
 * Never reorders ladders or mutates config.
 */
export function computeHealthWarnings(configDir, { days = STATS_DAYS, now = Date.now() } = {}) {
  const chunks = [];
  for (const name of [`${LEDGER_FILE}.1`, LEDGER_FILE]) {
    const file = safePath(configDir, name);
    if (!file) continue;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) chunks.push(fs.readFileSync(file, 'utf8'));
    } catch {
      // Unreadable ledger is already surfaced by stats.
    }
  }
  const since = now - days * DAY;
  const counts = new Map();
  const bump = (model, field) => {
    const key = clean(model);
    if (!key) return;
    const row = counts.get(key) ?? { dispatches: 0, failovers: 0, rejections: 0 };
    row[field] += 1;
    counts.set(key, row);
  };

  for (const line of chunks.join('\n').split('\n')) {
    let entry;
    try {
      entry = parseJson(line);
    } catch {
      continue;
    }
    if (!isObject(entry) || entry.step === 'run' || !(Date.parse(entry.ts) >= since)) continue;
    if (typeof entry.model === 'string' && entry.model.trim()) {
      bump(entry.model, 'dispatches');
      if (/reject/i.test(String(entry.outcome ?? ''))) bump(entry.model, 'rejections');
    }
    if (typeof entry.failoverFrom === 'string' && entry.failoverFrom.trim()) {
      bump(entry.failoverFrom, 'dispatches');
      bump(entry.failoverFrom, 'failovers');
    }
  }

  const warnings = [];
  for (const [model, { dispatches, failovers, rejections }] of counts.entries()) {
    const adverse = failovers + rejections;
    const rate = dispatches > 0 ? adverse / dispatches : 0;
    if (dispatches >= HEALTH_MIN_DISPATCHES && rate >= HEALTH_WARN_RATE) {
      warnings.push({
        model,
        dispatches,
        failovers,
        rejections,
        rate: Number(rate.toFixed(3)),
        message: `model ${model}: ${Math.round(rate * 100)}% failover/rejection rate (${adverse}/${dispatches} over ${days}d; advisory only)`,
      });
    }
  }
  return warnings.sort((a, b) => b.rate - a.rate || b.dispatches - a.dispatches || a.model.localeCompare(b.model));
}

function formatQuotaWindows(rawWindows, now) {
  return rawWindows.map((w) => {
    const remainingMs = w.resetsAt ? Math.max(0, Date.parse(w.resetsAt) - now) : null;
    return {
      provider: w.provider,
      pool: w.pool,
      windowMinutes: w.windowMinutes,
      remainingPct: w.remainingPct,
      resetsAt: w.resetsAt ?? null,
      countdown: remainingMs === null ? null : countdown(remainingMs),
    };
  });
}

export async function gatherStatus({
  configDir, cwd = process.cwd(), refresh = false, now = Date.now(), quota: quotaOptions,
} = {}) {
  let manifest = null;
  let manifestError = null;
  try {
    manifest = readManifest(configDir);
  } catch (error) {
    manifestError = error.message;
  }

  const { config, error: configError } = readConfigSafe(configDir);
  const installedVersion = manifest?.packageVersion ?? null;
  const versionDrift = Boolean(manifest && installedVersion !== PACKAGE_VERSION);

  let quota;
  if (!safePath(configDir, QUOTA_FILE)) {
    quota = {
      source: refresh ? 'live' : 'cache',
      checkedAt: null,
      stale: true,
      windows: [],
      error: `${QUOTA_FILE} is a symlink or unsafe path`,
    };
  } else if (refresh) {
    try {
      const live = await refreshQuota(configDir, { ...quotaOptions, refresh: true, now });
      const rawWindows = Object.values(live.providers ?? {}).flatMap((p) => p?.windows ?? []);
      quota = {
        source: 'live',
        checkedAt: live.checkedAt ?? new Date(now).toISOString(),
        stale: Boolean(live.stale),
        windows: formatQuotaWindows(rawWindows, now),
        error: null,
      };
    } catch (error) {
      quota = { source: 'live', checkedAt: null, stale: true, windows: [], error: error.message };
    }
  } else {
    const cached = readQuotaCache(configDir, now, { ttlMs: config?.quota?.ttlMs });
    const rawWindows = Object.values(cached.data?.providers ?? {}).flatMap((p) => p?.windows ?? []);
    const staleValues = Object.values(cached.staleByProvider ?? {});
    quota = {
      source: 'cache',
      checkedAt: cached.data?.checkedAt ?? null,
      stale: cached.stale || staleValues.some(Boolean),
      windows: formatQuotaWindows(rawWindows, now),
      error: null,
    };
  }

  const { locks, error: locksError } = readLocksSafe(configDir, now);
  const availability = readAvailabilitySafe(configDir, now);
  const guards = readGuardStatusSafe(configDir, now);
  const project = readProjectSafe(cwd, config?.maxParallelBuilders ?? null);

  let stats = null;
  let statsError = null;
  try {
    stats = summarizeStats(configDir, { days: STATS_DAYS, now });
  } catch (error) {
    statsError = error.message;
  }
  const healthWarnings = statsError ? [] : computeHealthWarnings(configDir, { days: STATS_DAYS, now });

  return {
    generatedAt: new Date(now).toISOString(),
    installation: {
      installed: Boolean(manifest),
      installedVersion,
      cliVersion: PACKAGE_VERSION,
      versionDrift,
      schemaVersion: config?.schemaVersion ?? (config ? 1 : null),
      subscriptions: config?.subscriptions ?? null,
      error: manifestError ?? configError,
    },
    quota,
    locks,
    locksError,
    availability,
    guards,
    project,
    stats,
    statsError,
    healthWarnings,
  };
}

export function formatStatus(status) {
  const { installation: inst, quota, locks, availability, guards, project, stats, healthWarnings } = status;
  const versionLine = inst.installed
    ? `t3-auto-build status: installed ${inst.installedVersion ?? 'unknown'}, CLI ${inst.cliVersion}${inst.versionDrift ? ' (drift: run init)' : ''}`
    : `t3-auto-build status: not installed, CLI ${inst.cliVersion}`;
  const subs = inst.subscriptions
    ? Object.entries(inst.subscriptions).map(([p, t]) => `${clean(p)}: ${clean(t)}`).join(', ')
    : (inst.schemaVersion === 1 ? 'legacy v1 config' : 'none');

  const lines = [
    versionLine,
    `subscriptions: ${subs}`,
    ...(inst.error ? [`warning: ${clean(inst.error, 180)}`] : []),
  ];

  if (quota.error) {
    lines.push(`quota (${quota.source}): error (${clean(quota.error, 160)})`);
  } else if (!quota.windows.length) {
    lines.push(`quota (${quota.source}): no cached windows${quota.stale ? ' (stale)' : ''}`);
  } else {
    lines.push(`quota (${quota.source}${quota.stale ? ', stale' : ''}):`);
    for (const w of quota.windows) {
      const span = w.windowMinutes >= 10_080 ? 'weekly' : w.windowMinutes === 300 ? '5h' : `${w.windowMinutes}m`;
      const reset = w.countdown ? `, resets in ${w.countdown}` : '';
      lines.push(`  ${clean(w.provider)}:${clean(w.pool)} (${span}): ${w.remainingPct}% left${reset}`);
    }
  }

  if (status.locksError) {
    lines.push(`cooldowns: error (${clean(status.locksError, 160)})`);
  } else if (!locks.length) {
    lines.push('cooldowns: none');
  } else {
    lines.push(`cooldowns (${locks.length}):`);
    for (const lock of locks) {
      lines.push(`  ${lock.key}: ${lock.countdown} left (${lock.window}; ${lock.reason})`);
    }
  }

  if (availability.error) {
    lines.push(`availability: error (${clean(availability.error, 160)})`);
  } else if (!availability.present) {
    lines.push('availability: missing (run check-models)');
  } else {
    const age = availability.ageHours === null ? '' : `, ${availability.ageHours}h old`;
    lines.push(
      `availability: ${availability.stale ? 'stale' : 'fresh'}${age}; `
      + `${availability.modelsCount} models (${availability.restrictedCount} restricted); `
      + `drift: ${availability.discoveredCount} discovered, ${availability.missingConfiguredCount} missing`,
    );
  }

  if (guards) {
    const seenPart = guards.observed
      ? `observed (${guards.ageHours === null ? 'recently' : `${guards.ageHours}h ago`})`
      : 'not yet observed';
    const ruleSummary = Object.entries(guards.byRule ?? {})
      .slice(0, 4)
      .map(([rule, count]) => `${rule}: ${count}`)
      .join(', ');
    const blocksPart = guards.blocks7d
      ? `${guards.blocks7d} block(s) in last ${guards.windowDays}d${ruleSummary ? ` (${ruleSummary})` : ''}`
      : `0 blocks in last ${guards.windowDays}d`;
    lines.push(`guards: ${seenPart}; ${blocksPart}${guards.error ? ` [warning: ${clean(guards.error, 120)}]` : ''}`);
  }

  const activeParts = [];
  if (project.activeRun.hasState) {
    activeParts.push(project.activeRun.valid ? `state (${project.activeRun.remaining ?? '?'} remaining)` : 'invalid state');
  }
  if (project.activeRun.hasPlan) activeParts.push('plan');
  lines.push(
    `project (${project.cwd}): active=${activeParts.length ? activeParts.join('+') : 'none'}, `
    + `saved runs=${project.savedRunsCount}, lessons=${project.lessonsCount}`,
  );
  if (project.policy) {
    lines.push(
      project.policy.valid
        ? `policy: ${clean(project.policy.summary, 180)}`
        : `policy: invalid (${clean((project.policy.errors ?? []).join('; '), 180)})`,
    );
  }
  if (project.error) lines.push(`project warning: ${clean(project.error, 180)}`);

  if (status.statsError) {
    lines.push(`stats (${STATS_DAYS}d): error (${clean(status.statsError, 160)})`);
  } else if (stats) {
    lines.push(
      `stats (${stats.windowDays}d): ${stats.totalRuns} runs, ${stats.totalSteps} steps, `
      + `failovers ${stats.failovers}, audit rejections ${stats.auditRejections}, avg ${(stats.avgDurationMs / 1000).toFixed(1)}s/step`,
    );
  }

  for (const warning of healthWarnings) {
    lines.push(`advisory: ${warning.message}`);
  }
  return lines.join('\n');
}
