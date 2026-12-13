import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { doctor } from '../lib/doctor.mjs';
import {
  POLICY_KEYS, POLICY_LEVELS, applyRepoPolicy, baselinePaths, floorLevel, loadRepoPolicy, matchPolicyGlob,
  matchingStrictPaths, summarizePolicy, validateRepoPolicy,
} from '../lib/policy.mjs';
import { formatPreflight, runPreflight } from '../lib/preflight.mjs';
import { resolveTiers, toConfig } from '../lib/plans.mjs';
import { sandbox, write } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 13, 10, 0, 0);

function setupPreflight(t, { maxParallelBuilders } = {}) {
  const box = sandbox(t);
  const cfg = toConfig(resolveTiers({ claude: 'max', codex: 'plus', antigravity: 'pro' }));
  if (maxParallelBuilders !== undefined) cfg.maxParallelBuilders = maxParallelBuilders;
  write(box.path('auto-build.config.json'), cfg);
  write(box.path('auto-build-availability.json'), {
    schemaVersion: 1,
    checkedAt: new Date(NOW).toISOString(),
    ttlMs: 43_200_000,
    binaries: {},
    models: {},
    discoveredNew: [],
    missingConfigured: [],
  });
  const emptyQuota = {
    claude: async () => ({ status: 'unknown', windows: [] }),
    codex: async () => ({ status: 'unknown', windows: [] }),
    antigravity: async () => ({ status: 'unknown', windows: [] }),
  };
  box.preflight = (opts = {}) => runPreflight({
    configDir: box.target,
    cwd: box.dir,
    now: NOW,
    which: () => null,
    quota: emptyQuota,
    ...opts,
  });
  return box;
}

test('validateRepoPolicy accepts valid tightening-only policies and rejects unknown or guard-relaxing keys', () => {
  assert.deepEqual(POLICY_KEYS, ['minLevel', 'maxParallelBuilders', 'strictPaths', 'requireDualAudit']);
  assert.deepEqual(POLICY_LEVELS, ['L1', 'L2', 'L3']);

  const ok = validateRepoPolicy({
    minLevel: 'L2',
    maxParallelBuilders: 2,
    strictPaths: ['./hooks/**', 'lib\\auth\\*.mjs', 'hooks/**'],
    requireDualAudit: true,
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.policy, {
    minLevel: 'L2',
    maxParallelBuilders: 2,
    strictPaths: ['hooks/**', 'lib/auth/*.mjs'],
    requireDualAudit: true,
  });

  const empty = validateRepoPolicy({});
  assert.equal(empty.valid, true);
  assert.deepEqual(empty.policy, { minLevel: null, maxParallelBuilders: null, strictPaths: [], requireDualAudit: false });

  // Reject guard-relaxing or arbitrary unknown keys.
  for (const key of ['allowFastModes', 'allowUsageCredits', 'retiredModels', 'bannedModels', 'allowlist', 'models', 'commands', 'noAudit', 'noTests']) {
    const res = validateRepoPolicy({ [key]: true });
    assert.equal(res.valid, false, key);
    assert.equal(res.policy, null, key);
    assert.match(res.errors[0], /unknown policy key/);
  }

  // Prototype-pollution keys parsed from JSON are rejected.
  const protoParsed = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(validateRepoPolicy(protoParsed).valid, false);
  assert.equal(validateRepoPolicy(null).valid, false);
  assert.equal(validateRepoPolicy([]).valid, false);
});

test('validateRepoPolicy rejects invalid field values and unsafe globs', () => {
  for (const badLevel of ['L0', 'L4', 'l2', 2, null]) {
    assert.equal(validateRepoPolicy({ minLevel: badLevel }).valid, false, String(badLevel));
  }
  for (const badMax of [0, 7, -1, 2.5, '2', null]) {
    assert.equal(validateRepoPolicy({ maxParallelBuilders: badMax }).valid, false, String(badMax));
  }
  for (const badDual of ['true', 1, null]) {
    assert.equal(validateRepoPolicy({ requireDualAudit: badDual }).valid, false, String(badDual));
  }
  for (const badPaths of [
    'hooks/**',
    ['/etc/passwd'],
    ['\\windows\\system32'],
    ['C:\\repo\\file.mjs'],
    ['../escape.mjs'],
    ['hooks/../secret.mjs'],
    ['hooks/./file.mjs'],
    [''],
    ['hooks/\x00bad.mjs'],
    [123],
  ]) {
    assert.equal(validateRepoPolicy({ strictPaths: badPaths }).valid, false, JSON.stringify(badPaths));
  }
});

test('matchPolicyGlob matches relative globs deterministically without backtracking blowup', () => {
  assert.equal(matchPolicyGlob('hooks/pre-tool-use.mjs', 'hooks/**'), true);
  assert.equal(matchPolicyGlob('hooks/sub/a.mjs', 'hooks/**'), true);
  assert.equal(matchPolicyGlob('lib/hooks/a.mjs', 'hooks/**'), false);
  assert.equal(matchPolicyGlob('db/migrations/001.sql', '**/*.sql'), true);
  assert.equal(matchPolicyGlob('schema.sql', '**/*.sql'), true);
  assert.equal(matchPolicyGlob('src/a.mjs', 'src/?.mjs'), true);
  assert.equal(matchPolicyGlob('src/ab.mjs', 'src/?.mjs'), false);
  assert.equal(matchPolicyGlob('.\\hooks\\pre-tool-use.mjs', 'hooks/*.mjs'), true);

  // Pathological wildcard input finishes in linear/polynomial time (no ReDoS).
  const start = Date.now();
  assert.equal(matchPolicyGlob(`${'a'.repeat(80)}b`, `${'a*'.repeat(25)}c`), false);
  assert.ok(Date.now() - start < 200);

  const extracted = baselinePaths([
    ' M hooks/pre-tool-use.mjs',
    'R  lib/old.mjs -> lib/auth/new.mjs',
    '?? "hooks/my guard.mjs"',
    ' M "src/auth/login form.tsx"',
    '?? "hooks/🚀/\\"auth\\".mjs"',
    'R  "lib/a -> b.mjs" -> "hooks/quoted \\"file\\".mjs"',
    '?? README.md',
  ]);
  assert.deepEqual(extracted, [
    'hooks/pre-tool-use.mjs',
    'lib/old.mjs',
    'lib/auth/new.mjs',
    'hooks/my guard.mjs',
    'src/auth/login form.tsx',
    'hooks/🚀/"auth".mjs',
    'lib/a -> b.mjs',
    'hooks/quoted "file".mjs',
    'README.md',
  ]);
  assert.deepEqual(matchingStrictPaths(extracted, ['hooks/**', 'lib/auth/**', 'src/auth/**']), [
    'hooks/pre-tool-use.mjs',
    'lib/auth/new.mjs',
    'hooks/my guard.mjs',
    'src/auth/login form.tsx',
    'hooks/🚀/"auth".mjs',
    'hooks/quoted "file".mjs',
  ]);
});

test('applyRepoPolicy only tightens and never relaxes global limits or complexity', () => {
  assert.equal(floorLevel('L0', 'L2'), 'L2');
  assert.equal(floorLevel('L1', 'L2'), 'L2');
  assert.equal(floorLevel('L3', 'L1'), 'L3');
  assert.equal(floorLevel('L2', null), 'L2');

  const { policy } = validateRepoPolicy({
    minLevel: 'L2',
    maxParallelBuilders: 5,
    strictPaths: ['hooks/**'],
    requireDualAudit: true,
  });

  // Global cap 2 cannot be raised to 5.
  const capped = applyRepoPolicy(policy, {
    globalMaxParallelBuilders: 2,
    flags: ['--fast', '--no-audit'],
    baseline: [' M hooks/pre-tool-use.mjs'],
  });
  assert.equal(capped.effectiveMaxParallelBuilders, 2);
  assert.equal(capped.effectiveMinLevel, 'L3');
  assert.deepEqual(capped.matchedStrictPaths, ['hooks/pre-tool-use.mjs']);
  assert.equal(capped.errors.length, 1);
  assert.match(capped.errors[0], /--no-audit is blocked by repo policy/);
  assert.ok(capped.warnings.some((w) => /floors complexity at L3 even under --fast/.test(w)));
  assert.ok(capped.warnings.some((w) => /strictPaths matched/.test(w)));

  // Lower policy cap tightens higher global cap (5 -> 2).
  const tighter = applyRepoPolicy(
    validateRepoPolicy({ maxParallelBuilders: 2 }).policy,
    { globalMaxParallelBuilders: 5, flags: [], baseline: [] },
  );
  assert.equal(tighter.effectiveMaxParallelBuilders, 2);
  assert.deepEqual(tighter.errors, []);
  assert.match(summarizePolicy(tighter), /maxParallelBuilders=2/);

  // Legacy v1 configs (null/undefined globalMax -> default 2) and explicit 0 cannot be raised by policy.
  const v1Clamped = applyRepoPolicy(
    validateRepoPolicy({ maxParallelBuilders: 6 }).policy,
    { globalMaxParallelBuilders: null, flags: [], baseline: [] },
  );
  assert.equal(v1Clamped.effectiveMaxParallelBuilders, 2);
  const zeroClamped = applyRepoPolicy(
    validateRepoPolicy({ maxParallelBuilders: 6 }).policy,
    { globalMaxParallelBuilders: 0, flags: [], baseline: [] },
  );
  assert.equal(zeroClamped.effectiveMaxParallelBuilders, 0);
});

test('loadRepoPolicy handles absent, BOM/CRLF, oversized, malformed, and symlinked policy files safely', (t) => {
  const box = sandbox(t);
  const absent = loadRepoPolicy(box.dir);
  assert.equal(absent.present, false);
  assert.equal(absent.valid, true);
  assert.equal(absent.policy, null);

  // BOM + CRLF valid policy
  const policyFile = path.join(box.dir, '.claude', 'auto-build-policy.json');
  fs.mkdirSync(path.dirname(policyFile), { recursive: true });
  fs.writeFileSync(policyFile, '\uFEFF{\r\n  "minLevel": "L2",\r\n  "requireDualAudit": true\r\n}\r\n');
  const loaded = loadRepoPolicy(box.dir);
  assert.equal(loaded.present, true);
  assert.equal(loaded.valid, true);
  assert.equal(loaded.policy.minLevel, 'L2');
  assert.equal(loaded.policy.requireDualAudit, true);

  // Oversized file (> 64 KiB) rejected
  fs.writeFileSync(policyFile, ' '.repeat(70_000));
  const oversized = loadRepoPolicy(box.dir);
  assert.equal(oversized.present, true);
  assert.equal(oversized.valid, false);
  assert.match(oversized.errors[0], /exceeds 65536 bytes/);

  // Malformed JSON rejected
  fs.writeFileSync(policyFile, '{not json');
  const badJson = loadRepoPolicy(box.dir);
  assert.equal(badJson.present, true);
  assert.equal(badJson.valid, false);
  assert.match(badJson.errors[0], /invalid JSON/);

  // Junction / symlinked .claude outside project refused
  const outside = path.join(box.dir, 'outside-claude');
  write(path.join(outside, 'auto-build-policy.json'), { minLevel: 'L1' });
  const proj = path.join(box.dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(proj, '.claude'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }
  const escaped = loadRepoPolicy(proj);
  assert.equal(escaped.present, true);
  assert.equal(escaped.valid, false);
  assert.match(escaped.errors[0], /symlink or resolves outside/);
});

test('preflight and doctor surface valid and invalid repo policies and enforce requireDualAudit', async (t) => {
  const box = setupPreflight(t, { maxParallelBuilders: 5 });
  assert.equal((await box.preflight()).policy, null);

  write(path.join(box.dir, '.claude', 'auto-build-policy.json'), {
    minLevel: 'L2',
    maxParallelBuilders: 2,
    strictPaths: ['hooks/**'],
    requireDualAudit: true,
  });

  const okRun = await box.preflight({ flags: '--fast' });
  assert.equal(okRun.policy.valid, true);
  assert.equal(okRun.policy.effectiveMaxParallelBuilders, 2);
  assert.equal(okRun.policy.effectiveMinLevel, 'L2');
  assert.deepEqual(okRun.errors, []);
  assert.ok(okRun.warnings.some((w) => /floors complexity at L2 even under --fast/.test(w)));
  const text = formatPreflight(okRun);
  assert.match(text, /^policy: minLevel=L2, maxParallelBuilders=2, strictPaths=1, requireDualAudit=true$/m);

  // --no-audit is blocked via preflight errors and CLI exits 2.
  const blocked = await box.preflight({ flags: '--no-audit' });
  assert.ok(blocked.errors.some((e) => /--no-audit is blocked by repo policy/.test(e)));
  const cliBlocked = box.cli('preflight', '--cwd', box.dir, '--flags', '--no-audit');
  assert.equal(cliBlocked.status, 2);
  assert.match(cliBlocked.stdout, /error: --no-audit is blocked by repo policy/);

  // --resume with saved state containing --no-audit or --fast still enforces repo policy.
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), {
    flags: ['--no-audit', '--fast'],
    remaining: ['wave 1'],
  });
  const resumedBlocked = await box.preflight({ flags: '--resume' });
  assert.ok(resumedBlocked.errors.some((e) => /--no-audit is blocked by repo policy/.test(e)));
  assert.ok(resumedBlocked.warnings.some((w) => /floors complexity at L2 even under --fast/.test(w)));
  const cliResumedBlocked = box.cli('preflight', '--cwd', box.dir, '--flags', '--resume');
  assert.equal(cliResumedBlocked.status, 2);
  assert.match(cliResumedBlocked.stdout, /error: --no-audit is blocked by repo policy/);
  fs.rmSync(path.join(box.dir, '.claude', 'auto-build-state.json'));

  // --resume <id> targeting a saved run with --no-audit rejects WITHOUT swapping or moving active run files.
  const savedId = '2026-12-12T10-00-00-000Z';
  const activeStateFile = path.join(box.dir, '.claude', 'auto-build-state.json');
  const savedStateFile = path.join(box.dir, '.claude', 'auto-build-saved', savedId, 'auto-build-state.json');
  write(activeStateFile, { flags: [], remaining: ['keep active'] });
  write(savedStateFile, { flags: ['--no-audit'], remaining: ['saved blocked'] });
  const savedBlocked = await box.preflight({ flags: `--resume ${savedId}` });
  assert.ok(savedBlocked.errors.some((e) => /--no-audit is blocked by repo policy/.test(e)));
  assert.equal(savedBlocked.saved.restored, null);
  assert.equal(savedBlocked.saved.stashed, null);
  assert.deepEqual(JSON.parse(fs.readFileSync(activeStateFile, 'utf8')).remaining, ['keep active']);
  assert.ok(fs.existsSync(savedStateFile), 'blocked saved run must stay untouched');

  // --dry-run --resume <cleanSavedId> must NOT inherit --no-audit from an unrelated active state.
  const cleanSavedId = '2026-12-12T11-00-00-000Z';
  write(activeStateFile, { flags: ['--no-audit'], remaining: ['active'] });
  write(path.join(box.dir, '.claude', 'auto-build-saved', cleanSavedId, 'auto-build-state.json'), { flags: [], remaining: ['clean'] });
  const dryClean = await box.preflight({ flags: `--dry-run --resume ${cleanSavedId}` });
  assert.deepEqual(dryClean.errors, []);
  fs.rmSync(activeStateFile);
  fs.rmSync(path.join(box.dir, '.claude', 'auto-build-saved'), { recursive: true, force: true });

  // Invalid policy fails preflight (exit 2) and doctor (exit 1).
  write(path.join(box.dir, '.claude', 'auto-build-policy.json'), { allowFastModes: true });
  const cliBad = box.cli('preflight', '--cwd', box.dir);
  assert.equal(cliBad.status, 2);
  assert.match(cliBad.stdout, /invalid repo policy.*unknown policy key/);

  // Doctor reports valid and invalid policies in cwd (clamping maxParallelBuilders to global config cap 1).
  const docBox = sandbox(t);
  assert.equal(docBox.cli('init', '--yes', '--claude-tier', 'pro').status, 0);
  write(path.join(docBox.dir, '.claude', 'auto-build-policy.json'), { minLevel: 'L3', maxParallelBuilders: 6, requireDualAudit: true });
  const okLines = [];
  assert.equal(doctor(docBox.target, { cwd: docBox.dir, log: (l) => okLines.push(l) }), 0, okLines.join('\n'));
  assert.ok(okLines.some((l) => /^ok\s+.*auto-build-policy\.json is valid \(minLevel=L3, maxParallelBuilders=1, requireDualAudit=true\)/.test(l)), okLines.join('\n'));

  write(path.join(docBox.dir, '.claude', 'auto-build-policy.json'), { unknownKey: 1 });
  const failLines = [];
  assert.equal(doctor(docBox.target, { cwd: docBox.dir, log: (l) => failLines.push(l) }), 1, failLines.join('\n'));
  assert.ok(failLines.some((l) => /^fail\s+.*auto-build-policy\.json: unknown policy key/.test(l)), failLines.join('\n'));
});
