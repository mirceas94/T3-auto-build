import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  AVAILABILITY_FILE, COOLDOWN_FILE, GUARD_LOG_FILE, GUARD_SEEN_FILE, LEDGER_FILE, QUOTA_FILE,
} from '../hooks/_shared.mjs';
import { MANIFEST_FILE } from '../lib/manifest.mjs';
import { PACKAGE_VERSION } from '../lib/paths.mjs';
import { computeHealthWarnings, formatStatus, gatherStatus } from '../lib/status.mjs';
import { sandbox, write } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const HOUR = 3_600_000;

test('gatherStatus combines versions, tiers, cached quota, locks, availability, project runs/lessons/policy, and 30d stats without live probes', async (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes', '--claude-tier', 'max', '--codex-tier', 'plus').status, 0);

  // Simulate installed version drift in manifest.
  const manifestPath = box.path(MANIFEST_FILE);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.packageVersion = '3.1.0';
  write(manifestPath, manifest);

  // Cached quota window (fresh).
  write(box.path(QUOTA_FILE), {
    schemaVersion: 1,
    checkedAt: new Date(NOW - 60_000).toISOString(),
    providers: {
      codex: {
        status: 'ok',
        checkedAt: new Date(NOW - 60_000).toISOString(),
        windows: [{
          provider: 'codex',
          pool: 'standard',
          windowMinutes: 300,
          remainingPct: 68,
          resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
        }],
      },
    },
  });

  // One active lock + one expired lock (expired ignored without mutating file).
  const cooldownFile = box.path(COOLDOWN_FILE);
  const cooldownData = {
    'provider:claude': {
      scope: 'provider',
      window: '5h',
      until: new Date(NOW + HOUR).toISOString(),
      reason: 'hit 5h cap',
      source: 'manual',
    },
    'provider:codex': {
      scope: 'provider',
      window: 'burst',
      until: new Date(NOW - 1000).toISOString(),
      reason: 'expired',
      source: 'manual',
    },
  };
  write(cooldownFile, cooldownData);
  const cooldownBefore = fs.readFileSync(cooldownFile, 'utf8');

  // Availability cache with 1 active restricted model, 1 expired manual mark (ignored), and drift counts.
  write(box.path(AVAILABILITY_FILE), {
    schemaVersion: 1,
    checkedAt: new Date(NOW - 2 * HOUR).toISOString(),
    ttlMs: 43_200_000,
    binaries: {},
    models: {
      'codex:gpt-6.3-astra': { status: 'available', source: 'probe', checkedAt: new Date(NOW - 2 * HOUR).toISOString() },
      'codex:gpt-6.1-terra': { status: 'unavailable', source: 'mark', checkedAt: new Date(NOW - 2 * HOUR).toISOString(), until: new Date(NOW + HOUR).toISOString() },
      'codex:gpt-6-luna': { status: 'unavailable', source: 'mark', checkedAt: new Date(NOW - 2 * HOUR).toISOString(), until: new Date(NOW - 1000).toISOString() },
    },
    discoveredNew: [{ provider: 'codex', model: 'gpt-6.4-sol', supersedes: 'gpt-6.2-sol' }],
    missingConfigured: ['claude:claude-fable-5-2'],
  });

  // Project active run, saved run, lessons, and policy.
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { remaining: ['wave 2', 'wave 3'] });
  write(path.join(box.dir, '.claude', 'auto-build-plan.md'), '## Waves\n- Wave 1\n');
  write(path.join(box.dir, '.claude', 'auto-build-saved', '2026-12-12T10-00-00-000Z', 'auto-build-state.json'), { remaining: ['wave 1'] });
  write(path.join(box.dir, '.claude', 'auto-build-lessons.md'), '- 2026-12-12 first lesson\n- 2026-12-13 second lesson\n');
  write(path.join(box.dir, '.claude', 'auto-build-policy.json'), { minLevel: 'L2', requireDualAudit: true });

  // Ledger with >=50% adverse rate on gpt-6.2-sol (3 failovers + 1 rejection over 5 dispatches = 80%)
  // and healthy rate on claude-opus-5-5 (1 rejection over 5 dispatches = 20%).
  const ts = new Date(NOW - HOUR).toISOString();
  const ledgerLines = [
    JSON.stringify({ ts, step: 'run', level: 'L2', outcome: 'DONE' }),
    JSON.stringify({ ts, step: 'build', provider: 'codex', model: 'gpt-6.3-astra', failoverFrom: 'gpt-6.2-sol', outcome: 'ok', durationMs: 2000 }),
    JSON.stringify({ ts, step: 'build', provider: 'codex', model: 'gpt-6.3-astra', failoverFrom: 'gpt-6.2-sol', outcome: 'ok', durationMs: 2000 }),
    JSON.stringify({ ts, step: 'build', provider: 'codex', model: 'gpt-6.3-astra', failoverFrom: 'gpt-6.2-sol', outcome: 'ok', durationMs: 2000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'codex', model: 'gpt-6.2-sol', outcome: 'rejected', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'build', provider: 'codex', model: 'gpt-6.2-sol', outcome: 'ok', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'claude', model: 'claude-opus-5-5', outcome: 'rejected', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'claude', model: 'claude-opus-5-5', outcome: 'ok', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'claude', model: 'claude-opus-5-5', outcome: 'ok', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'claude', model: 'claude-opus-5-5', outcome: 'ok', durationMs: 1000 }),
    JSON.stringify({ ts, step: 'audit', provider: 'claude', model: 'claude-opus-5-5', outcome: 'ok', durationMs: 1000 }),
  ];
  write(box.path(LEDGER_FILE), `${ledgerLines.join('\n')}\n`);

  let liveCalled = false;
  const result = await gatherStatus({
    configDir: box.target,
    cwd: box.dir,
    now: NOW,
    quota: {
      which: () => { liveCalled = true; return '/bin/mock'; },
      runner: async () => { liveCalled = true; return { status: 0, stdout: '', stderr: '' }; },
      rpcRunner: async () => { liveCalled = true; return { status: 0, result: {} }; },
    },
  });

  assert.equal(liveCalled, false, 'status without --refresh must never run live quota probes');
  assert.equal(fs.readFileSync(cooldownFile, 'utf8'), cooldownBefore, 'status must be strictly read-only');

  assert.equal(result.installation.installed, true);
  assert.equal(result.installation.installedVersion, '3.1.0');
  assert.equal(result.installation.cliVersion, PACKAGE_VERSION);
  assert.equal(result.installation.versionDrift, true);
  assert.deepEqual(result.installation.subscriptions, { claude: 'max', codex: 'plus', antigravity: 'none' });

  assert.equal(result.quota.source, 'cache');
  assert.equal(result.quota.windows.length, 1);
  assert.equal(result.quota.windows[0].remainingPct, 68);
  assert.equal(result.quota.windows[0].countdown, '2h 0m 0s');

  assert.equal(result.locks.length, 1);
  assert.equal(result.locks[0].key, 'provider:claude');

  assert.equal(result.availability.stale, false);
  assert.equal(result.availability.modelsCount, 2);
  assert.equal(result.availability.restrictedCount, 1);
  assert.equal(result.availability.discoveredCount, 1);
  assert.equal(result.availability.missingConfiguredCount, 1);

  assert.equal(result.project.activeRun.hasState, true);
  assert.equal(result.project.activeRun.hasPlan, true);
  assert.equal(result.project.activeRun.remaining, 2);
  assert.equal(result.project.savedRunsCount, 1);
  assert.equal(result.project.lessonsCount, 2);
  assert.equal(result.project.policy.valid, true);

  assert.equal(result.stats.totalRuns, 1);
  assert.equal(result.stats.totalSteps, 10);
  assert.equal(result.healthWarnings.length, 1);
  assert.equal(result.healthWarnings[0].model, 'gpt-6.2-sol');
  assert.equal(result.healthWarnings[0].dispatches, 5);
  assert.equal(result.healthWarnings[0].rate, 0.8);

  const text = formatStatus(result);
  assert.match(text, /drift: run init/);
  assert.match(text, /codex:standard \(5h\): 68% left, resets in 2h 0m 0s/);
  assert.match(text, /provider:claude: 1h 0m 0s left/);
  assert.match(text, /drift: 1 discovered, 1 missing/);
  assert.match(text, /active=state \(2 remaining\)\+plan, saved runs=1, lessons=2/);
  assert.match(text, /policy: minLevel=L2, requireDualAudit=true/);
  assert.match(text, /advisory: model gpt-6\.2-sol: 80% failover\/rejection rate \(4\/5 over 30d; advisory only\)/);
});

test('status CLI supports --cwd and --json cleanly even on an uninstalled target, and --refresh triggers live quota read', async (t) => {
  const box = sandbox(t);
  const res = box.cli('status', '--cwd', box.dir, '--json');
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.installation.installed, false);
  assert.equal(parsed.installation.cliVersion, PACKAGE_VERSION);
  assert.deepEqual(parsed.locks, []);
  assert.equal(parsed.project.savedRunsCount, 0);
  assert.equal(parsed.project.lessonsCount, 0);
  assert.deepEqual(parsed.healthWarnings, []);

  // --refresh invokes live quota readers when enabled.
  assert.equal(box.cli('init', '--yes', '--codex-tier', 'plus').status, 0);
  let refreshed = false;
  const prevToggle = process.env.T3AB_QUOTA_READERS;
  delete process.env.T3AB_QUOTA_READERS;
  try {
    const live = await gatherStatus({
      configDir: box.target,
      cwd: box.dir,
      refresh: true,
      now: NOW,
      quota: {
        providers: ['codex'],
        which: (name) => (name === 'codex' ? 'codex' : null),
        rpcRunner: async () => {
          refreshed = true;
          return {
            ok: true,
            result: {
              rateLimits: {
                primary: {
                  usedPercent: 9,
                  windowDurationMins: 300,
                  resetsAt: Math.floor((NOW + HOUR) / 1000),
                },
              },
            },
          };
        },
      },
    });
    assert.equal(refreshed, true);
    assert.equal(live.quota.source, 'live');
    assert.equal(live.quota.windows[0].remainingPct, 91);
  } finally {
    if (prevToggle === undefined) delete process.env.T3AB_QUOTA_READERS;
    else process.env.T3AB_QUOTA_READERS = prevToggle;
  }

  // Invalid active state shape (non-object or non-array field) sets valid=false, and policy clamps maxParallelBuilders.
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), ['not', 'an', 'object']);
  write(path.join(box.dir, '.claude', 'auto-build-policy.json'), { maxParallelBuilders: 6 });
  const badState = await gatherStatus({ configDir: box.target, cwd: box.dir, now: NOW });
  assert.equal(badState.project.activeRun.hasState, true);
  assert.equal(badState.project.activeRun.valid, false);
  // codex:plus has maxParallelBuilders=1, so policy 6 must clamp to 1.
  assert.equal(badState.project.policy.summary, 'maxParallelBuilders=1');
});

test('computeHealthWarnings includes rotated .1 ledger and respects minimum 5-dispatch threshold', (t) => {
  const box = sandbox(t);
  const ts = new Date(NOW - HOUR).toISOString();
  // 4 failures (< 5 dispatches) should NOT warn; 3 in .1 + 2 in current = 5 dispatches with 3 failures (60%) SHOULD warn.
  const rotated = [
    JSON.stringify({ ts, step: 'audit', model: 'model-a', outcome: 'rejected' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-a', outcome: 'rejected' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-a', outcome: 'rejected' }),
  ];
  const current = [
    JSON.stringify({ ts, step: 'audit', model: 'model-a', outcome: 'ok' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-a', outcome: 'ok' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-small', outcome: 'rejected' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-small', outcome: 'rejected' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-small', outcome: 'rejected' }),
    JSON.stringify({ ts, step: 'audit', model: 'model-small', outcome: 'rejected' }),
  ];
  write(box.path(`${LEDGER_FILE}.1`), `${rotated.join('\n')}\n`);
  write(box.path(LEDGER_FILE), `${current.join('\n')}\n`);

  const warnings = computeHealthWarnings(box.target, { now: NOW });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].model, 'model-a');
  assert.equal(warnings[0].dispatches, 5);
  assert.equal(warnings[0].rejections, 3);
  assert.equal(warnings[0].rate, 0.6);
});

test('gatherStatus summarizes guard heartbeat and 7-day blocks across rotated block log', async (t) => {
  const box = sandbox(t);
  assert.equal(box.cli('init', '--yes', '--claude-tier', 'pro').status, 0);
  write(box.path(GUARD_SEEN_FILE), {
    schemaVersion: 1,
    lastSeenAt: new Date(NOW - 30 * 60_000).toISOString(),
    hook: 'pre-tool-use',
    event: 'PreToolUse',
  });
  const recent1 = new Date(NOW - 2 * HOUR).toISOString();
  const recent2 = new Date(NOW - HOUR).toISOString();
  const old = new Date(NOW - 10 * 24 * HOUR).toISOString();
  write(box.path(`${GUARD_LOG_FILE}.1`), `${[
    JSON.stringify({ ts: old, event: 'PreToolUse', tool: 'Write', rule: 'secret-file', reason: 'too old' }),
    JSON.stringify({ ts: recent1, event: 'PreToolUse', tool: 'Write', rule: 'secret-file', reason: 'blocked .env' }),
  ].join('\n')}\n`);
  write(box.path(GUARD_LOG_FILE), `${[
    JSON.stringify({ ts: recent2, event: 'PreSkillShellCommand', tool: 'PreSkillShellCommand', rule: 'remote-shell', reason: 'blocked curl | sh' }),
    'not valid json',
  ].join('\n')}\n`);

  const status = await gatherStatus({ configDir: box.target, cwd: box.dir, now: NOW });
  assert.equal(status.guards.observed, true);
  assert.equal(status.guards.ageHours, 0.5);
  assert.equal(status.guards.blocks7d, 2);
  assert.deepEqual(status.guards.byRule, { 'remote-shell': 1, 'secret-file': 1 });
  assert.equal(status.guards.recent.length, 2);
  assert.equal(status.guards.recent[0].rule, 'remote-shell');
  assert.equal(status.guards.error, null);

  const formatted = formatStatus(status);
  assert.match(formatted, /^guards: observed \(0\.5h ago\); 2 block\(s\) in last 7d \(remote-shell: 1, secret-file: 1\)$/m);
});
