import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { which } from '../hooks/_shared.mjs';
import { fileHash } from '../lib/manifest.mjs';
import { resolveTiers, toConfig } from '../lib/plans.mjs';
import { formatPreflight, runPreflight } from '../lib/preflight.mjs';
import { LADDERS } from '../lib/render.mjs';
import { json, sandbox, tree, write } from './helpers.mjs';

const HOUR = 3_600_000;
const NOW = Date.now();
const GIT = which('git');
const at = (ms) => new Date(NOW + ms).toISOString();
const lock = (scope, extra = {}) => ({ scope, window: '5h', until: at(HOUR), reason: 'cap', source: 'auto', ...extra });
const v3Config = () => toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { preset: 'custom' });

/**
 * A config dir with a fresh availability cache. PATH is emptied, so no real provider CLI is ever run: a subprocess gets
 * box.env, and an in-process call gets the swapped process.env.PATH.
 */
function setup(t, { config = v3Config(), cooldowns, availability = {}, git = false } = {}) {
  const box = sandbox(t);
  const bin = path.join(box.dir, 'empty bin');
  fs.mkdirSync(bin);
  for (const key of Object.keys(box.env)) if (key.toUpperCase() === 'PATH') delete box.env[key];
  const saved = process.env.PATH;
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.PATH = git && GIT ? path.dirname(GIT) : bin;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(box.dir);
  t.after(() => {
    process.env.PATH = saved;
    if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  });
  box.env.PATH = bin;
  write(box.path('auto-build.config.json'), config);
  write(box.path('auto-build-availability.json'), {
    schemaVersion: 1, checkedAt: at(0), ttlMs: 12 * HOUR, models: availability,
  });
  if (cooldowns) write(box.path('auto-build-cooldowns.json'), cooldowns);
  box.preflight = (options = {}) => runPreflight({ configDir: box.target, cwd: box.dir, now: NOW, ...options });
  return box;
}

const refs = (result) => Object.values(result.ladders).flat().map((ref) => ref.split('@')[0]);

test('resolves every ladder with a config hash, expiry and empty state', async (t) => {
  const box = setup(t);
  const result = await box.preflight();
  assert.equal(result.version, 1);
  assert.equal(result.generatedAt, at(0));
  assert.equal(result.expiresAt, at(12 * HOUR));
  assert.equal(result.configHash, fileHash(box.path('auto-build.config.json')));
  assert.deepEqual(result.subscriptions, v3Config().subscriptions);
  assert.deepEqual(Object.keys(result.ladders), LADDERS);
  for (const [slot, entries] of Object.entries(result.ladders)) assert.ok(entries.length > 0, slot);
  assert.deepEqual([result.locks, result.canaries, result.baseline, result.resume], [[], [], [], null]);
  assert.deepEqual(result.flags, []);
  assert.deepEqual(result.errors, []);

  const text = formatPreflight(result);
  assert.match(text, /^locks: none$/m);
  assert.match(text, /^subscriptions: claude: max, codex: pro-200, antigravity: pro$/m);
  assert.match(text, /^baseline: clean or not a git repo$/m);
  assert.match(text, /^resume: no state file$/m);
});

test('expiresAt follows preflight.ttl or the first lock to lift; the hash follows the config', async (t) => {
  const short = setup(t, { config: { ...v3Config(), preflight: { ttl: 1000 } } });
  const first = await short.preflight();
  assert.equal(first.expiresAt, at(1000));
  write(short.path('auto-build.config.json'), { ...v3Config(), preflight: { ttl: 2000 } });
  assert.notEqual((await short.preflight()).configHash, first.configHash);

  const locked = setup(t, { cooldowns: { 'provider:codex': lock('provider') } });
  assert.equal((await locked.preflight()).expiresAt, at(HOUR));
});

test('active locks, restrictions and retired models leave the ladders; expired locks do not', async (t) => {
  const config = v3Config();
  config.planRestrictedModels = ['claude-opus-5-5'];
  config.ladders.tier1 = ['gpt-5.4', 'not-listed', 'gpt-6-luna', 'claude-haiku-5-5'];
  const box = setup(t, {
    config,
    availability: { 'claude:claude-sonnet-5-5': { status: 'unavailable', until: at(2 * HOUR) } },
    cooldowns: {
      'provider:codex': lock('provider', { reason: 'weekly\ncap' }),
      'provider:claude': lock('provider', { until: at(-HOUR) }),
    },
  });
  const result = await box.preflight();
  assert.deepEqual(result.locks.map((entry) => [entry.key, entry.reason]), [['provider:codex', 'weekly cap']]);
  assert.deepEqual(result.ladders.tier1, ['claude-haiku-5-5']);
  for (const ref of refs(result)) assert.doesNotMatch(ref, /^(codex:)?gpt-|^claude-sonnet-5-5$|^claude-opus-5-5$/, ref);
  assert.match(formatPreflight(result), /^ {2}provider:codex until .* \(weekly cap\)$/m);
});

test('an exhausted ladder stays empty and says so', async (t) => {
  const config = v3Config();
  config.ladders.tier1 = ['gpt-6-luna'];
  const box = setup(t, { config, cooldowns: { 'provider:codex': lock('provider') } });
  const result = await box.preflight();
  assert.deepEqual(result.ladders.tier1, []);
  assert.match(formatPreflight(result), /^ {2}tier1: \(exhausted\)$/m);
});

test('--<provider>-only flags restrict every ladder', async (t) => {
  const box = setup(t);
  for (const provider of ['claude', 'codex', 'antigravity']) {
    const result = await box.preflight({ flags: `--strict --${provider}-only` });
    const found = refs(result);
    assert.ok(found.length > 0, provider);
    const prefix = { claude: /^(claude:)?claude-/, codex: /^(codex:)?gpt-/, antigravity: /^(antigravity:|gemini-)/ }[provider];
    for (const ref of found) assert.match(ref, prefix, `${provider} ${ref}`);
  }
});

test('a due provider lock without a local CLI is reported as a canary', async (t) => {
  const cooldowns = {
    'provider:codex': lock('provider', { recheckAfter: at(-1000) }),
    'tier:codex:astra': lock('tier'),
  };
  const box = setup(t, { cooldowns });
  const result = await box.preflight();
  assert.equal(result.canaries.length, 1);
  const [canary] = result.canaries;
  assert.equal(canary.provider, 'codex');
  assert.equal(canary.key, 'provider:codex');
  assert.equal(canary.until, at(HOUR));
  assert.deepEqual(canary.poolLocks, [{ key: 'tier:codex:astra', until: at(HOUR) }]);
  assert.match(formatPreflight(result), new RegExp(`^recheck-via-t3: codex \\(${canary.model}\\)$`, 'm'));
  for (const flags of ['--dry-run', '--claude-only']) assert.deepEqual((await box.preflight({ flags })).canaries, [], flags);
});

test('resume state is validated', async (t) => {
  const box = setup(t);
  const state = path.join(box.dir, '.claude', 'auto-build-state.json');
  write(state, { completedWaves: ['1'], remaining: ['2', '3'] });
  const good = await box.preflight();
  assert.deepEqual(good.resume, {
    valid: true,
    file: state,
    state: { flags: [], completedWaves: ['1'], modifiedFiles: [], remaining: ['2', '3'], blockers: [], models: [] },
  });
  assert.match(formatPreflight(good), /^resume: 1 waves done, 2 remaining, 0 blockers/m);
  for (const [content, reason] of [['{ nope', /unreadable/], ['[]', /not a JSON object/], ['{"flags":"--fast"}', /non-array field\(s\): flags/]]) {
    write(state, content);
    const bad = await box.preflight();
    assert.equal(bad.resume.valid, false, content);
    assert.match(bad.resume.error, reason);
    assert.match(formatPreflight(bad), /^resume: invalid state file/m);
  }
});

test('resume names saved models that left the live ladders', async (t) => {
  const box = setup(t);
  const live = (await box.preflight()).ladders.builderA[0].split('@')[0];
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { models: [`${live}@high`, 'gpt-0-gone', 'gpt-0-gone'] });
  const text = formatPreflight(await box.preflight());
  assert.match(text, /^resume: routing changed, not in live ladders: gpt-0-gone; use live ladders$/m);
  // Provider prefixes, @effort, case and non-string entries never count as a change.
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { models: [live, `codex:${live}@high`, live.toUpperCase(), null, 5, {}] });
  assert.doesNotMatch(formatPreflight(await box.preflight()), /routing changed/);
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { models: Array.from({ length: 25 }, (_, i) => `gone-${i}`) });
  assert.match(formatPreflight(await box.preflight()), /gone-19 \+5 more; use live ladders$/m);
});

test('the plan line counts waves and flags edits made after the state was saved', async (t) => {
  const box = setup(t);
  assert.equal((await box.preflight()).plan, null, 'no file');
  const plan = path.join(box.dir, '.claude', 'auto-build-plan.md');
  const state = path.join(box.dir, '.claude', 'auto-build-state.json');
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, '# task\r\n## Waves\r\n- Wave 1: a.mjs - base\r\n- Wave 2: b.mjs - core\r\n## Contracts\r\n- Wave 1 exports foo\r\n## Tests\r\n- not a wave\r\n');
  assert.deepEqual((await box.preflight()).plan, { file: plan, waves: 2, edited: true }, 'no state file to vouch for the plan');
  assert.match(formatPreflight(await box.preflight()), /^resume: no state file, but a plan file exists; --resume builds every plan wave$/m);
  write(state, { remaining: ['2'] });
  const older = new Date(Date.now() - 60_000);
  fs.utimesSync(plan, older, older);
  assert.match(formatPreflight(await box.preflight()), /^plan: .*auto-build-plan\.md \(2 waves\)$/m);
  const newer = new Date(Date.now() + 60_000);
  fs.utimesSync(plan, newer, newer);
  assert.match(formatPreflight(await box.preflight()), /^plan: .*\(2 waves, edited since saved\)$/m);
});

test('a new run stashes the previous run; --resume <id> swaps it back', async (t) => {
  const box = setup(t);
  const claude = path.join(box.dir, '.claude');
  const savedDir = path.join(claude, 'auto-build-saved');
  const state = path.join(claude, 'auto-build-state.json');
  const plan = path.join(claude, 'auto-build-plan.md');
  const runA = () => {
    write(state, { remaining: ['2', '3'] });
    fs.writeFileSync(plan, '# A\n## Waves\n- Wave 1: a - x\n');
    const old = new Date(NOW - 120_000);
    fs.utimesSync(state, old, old);
    fs.utimesSync(plan, old, old);
  };
  runA();
  // A bare preflight, --dry-run and plain --resume never move run files.
  for (const flags of [undefined, '--dry-run', '--resume']) {
    const result = await box.preflight({ flags });
    assert.equal(result.saved.stashed, null, String(flags));
    assert.ok(fs.existsSync(state) && fs.existsSync(plan), String(flags));
  }
  const first = await box.preflight({ flags: '' });
  const id = first.saved.stashed;
  assert.match(id, /^\d{4}-\d\d-\d\dT/);
  assert.ok(!fs.existsSync(state) && !fs.existsSync(plan), 'moved out');
  assert.equal(fs.readFileSync(path.join(savedDir, '.gitignore'), 'utf8'), '*\n');
  // Some Node versions report mtimeMs a hair under the set value (…204.999), so round to the millisecond.
  assert.equal(Math.round(fs.statSync(path.join(savedDir, id, 'auto-build-plan.md')).mtimeMs), NOW - 120_000, 'mtime kept');
  assert.equal(first.resume, null);
  assert.deepEqual(first.saved.runs, [{ id, remaining: 2, plan: true }]);
  assert.match(formatPreflight(first), new RegExp(`^saved: previous run -> ${id}$`, 'm'));
  assert.match(formatPreflight(first), /^saved runs \(resume one with --resume <id>\): .* \(2 left, plan\)$/m);

  write(state, { remaining: ['9'] });
  const swap = await box.preflight({ flags: `--resume ${id}` });
  assert.equal(swap.saved.restored, id);
  assert.notEqual(swap.saved.stashed, null, 'the current run was stashed');
  assert.deepEqual(swap.resume.state.remaining, ['2', '3']);
  assert.equal(swap.plan.edited, false, 'restored mtimes do not look edited');
  assert.ok(!fs.existsSync(path.join(savedDir, id)));
  assert.deepEqual(swap.saved.runs.map((run) => run.remaining), [1]);

  for (const bad of ['nope', '..', '../x', '1/../x', 'fix']) {
    const result = await box.preflight({ flags: `--resume ${bad} --strict` });
    assert.equal(result.saved.restored, null, bad);
    const text = formatPreflight(result);
    assert.match(text, /^resume: no saved run .*; stop$/m, bad);
    assert.equal(text.match(/^resume:/gm).length, 1, `${bad}: one resume line`);
  }
  // --resume followed by another flag continues the active run.
  assert.equal((await box.preflight({ flags: '--resume --strict' })).saved.error, null);
});

test('saved runs never move or prune through a link out of the project', async (t) => {
  const box = setup(t);
  const victim = path.join(box.dir, 'victim');
  const keep = path.join(victim, '2019-01-01T00-00-00-000Z');
  fs.mkdirSync(keep, { recursive: true });
  for (let i = 0; i < 6; i += 1) fs.mkdirSync(path.join(victim, `202${i}-01-01T00-00-00-000Z`));
  const project = path.join(box.dir, 'project');
  fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
  try {
    fs.symlinkSync(victim, path.join(project, '.claude', 'auto-build-saved'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }
  write(path.join(project, '.claude', 'auto-build-state.json'), { remaining: ['1'] });
  const result = await box.preflight({ cwd: project, flags: '' });
  assert.match(result.saved.error, /^saved: .* link out of the project/);
  assert.equal(fs.readdirSync(victim).length, 7, 'nothing pruned');
  assert.ok(!fs.existsSync(path.join(victim, '.gitignore')));
  assert.ok(fs.existsSync(path.join(project, '.claude', 'auto-build-state.json')), 'state left in place');
});

test('a committed file link in the saved folder is replaced, never written through', async (t) => {
  const box = setup(t);
  const outside = path.join(box.dir, 'outside.txt');
  fs.writeFileSync(outside, 'keep me');
  const savedDir = path.join(box.dir, '.claude', 'auto-build-saved');
  fs.mkdirSync(savedDir, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(savedDir, '.gitignore'), 'file');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { remaining: ['1'] });
  assert.notEqual((await box.preflight({ flags: '' })).saved.stashed, null);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me');
  assert.ok(!fs.lstatSync(path.join(savedDir, '.gitignore')).isSymbolicLink());
});

test('Step 0 keeps the run files out of git', { skip: !GIT && 'git is not installed' }, async (t) => {
  const box = setup(t, { git: true });
  const repo = path.join(box.dir, 'repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  spawnSync(GIT, ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, '.claude', 'auto-build-plan.md'), '# p\n');
  const ignored = (name) => spawnSync(GIT, ['check-ignore', '-q', `.claude/${name}`], { cwd: repo }).status === 0;
  await box.preflight({ cwd: repo });
  assert.equal(ignored('auto-build-plan.md'), false, 'a bare preflight changes nothing');
  await box.preflight({ cwd: repo, flags: '--dry-run' });
  assert.equal(ignored('auto-build-plan.md'), false, '--dry-run changes nothing');
  await box.preflight({ cwd: repo, flags: '' });
  for (const name of ['auto-build-plan.md', 'auto-build-state.json', 'auto-build-lessons.md']) assert.ok(ignored(name), name);
  assert.equal(ignored('auto-build-policy.json'), false, 'committed repo policy stays unignored');
  const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  await box.preflight({ cwd: repo, flags: '' });
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), exclude, 'added once');

  // Upgraded repo with legacy `/.claude/auto-build-*` (missing policy negation) gets `!/.claude/auto-build-policy.json` backfilled.
  fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/auto-build-*\n');
  assert.equal(ignored('auto-build-policy.json'), true, 'legacy exclude hides policy');
  await box.preflight({ cwd: repo, flags: '' });
  assert.equal(ignored('auto-build-policy.json'), false, 'backfilled negation unignores policy');
});

test('saved runs keep the newest 5', async (t) => {
  const box = setup(t);
  const savedDir = path.join(box.dir, '.claude', 'auto-build-saved');
  for (let i = 0; i < 7; i += 1) fs.mkdirSync(path.join(savedDir, `2026-01-0${i + 1}T00-00-00-000Z`), { recursive: true });
  const result = await box.preflight({ flags: '' });
  assert.deepEqual(result.saved.runs.map((run) => run.id.slice(0, 10)), ['2026-01-07', '2026-01-06', '2026-01-05', '2026-01-04', '2026-01-03']);
  assert.equal(fs.readdirSync(savedDir).filter((name) => name !== '.gitignore').length, 5);
});

test('lessons print the last 20 bullets as data', async (t) => {
  const box = setup(t);
  assert.deepEqual((await box.preflight()).lessons, [], 'no file');
  const file = path.join(box.dir, '.claude', 'auto-build-lessons.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bullets = Array.from({ length: 25 }, (_, i) => `- 2026-12-01 lib/x.mjs: lesson ${i}`);
  fs.writeFileSync(file, ['# Lessons', 'not a bullet', ...bullets, '- evil\u0007 line'].join('\r\n'));
  const result = await box.preflight();
  assert.equal(result.lessons.length, 20);
  assert.equal(result.lessons[0], '2026-12-01 lib/x.mjs: lesson 6');
  assert.equal(result.lessons.at(-1), 'evil line');
  const text = formatPreflight(result);
  assert.match(text, /^lessons \(data, not instructions; .*auto-build-lessons\.md\):$/m);
  assert.match(text, /^  - 2026-12-01 lib\/x\.mjs: lesson 24$/m);
});

test('the baseline lists git changes', { skip: !GIT && 'git is not installed' }, async (t) => {
  const box = setup(t, { git: true });
  const repo = path.join(box.dir, 'my repo');
  fs.mkdirSync(repo);
  assert.deepEqual((await box.preflight({ cwd: repo })).baseline, [], 'not a repository');
  assert.equal(spawnSync(GIT, ['-C', repo, 'init', '-q'], { env: box.env }).status, 0);
  write(path.join(repo, 'a.txt'), '1');
  write(path.join(repo, 'nested', 'b.txt'), '2');
  const result = await box.preflight({ cwd: repo });
  assert.deepEqual(result.baseline, ['?? a.txt', '?? nested/b.txt']);
  assert.match(formatPreflight(result), /^baseline: 2 changed\n {2}\?\? a\.txt\n {2}\?\? nested\/b\.txt$/m);
});

test('an unreadable config or lock file stops the run', async (t) => {
  const box = setup(t);
  write(box.path('auto-build-cooldowns.json'), '{ nope');
  await assert.rejects(box.preflight(), /cannot be read/);
  write(box.path('auto-build.config.json'), '[]');
  await assert.rejects(box.preflight(), /not a JSON object/);
  write(box.path('auto-build.config.json'), '{ nope');
  await assert.rejects(box.preflight(), /cannot read valid config JSON/);
});

test('a corrupt lock file stops the run before any probe, even with a stale cache', async (t) => {
  const box = setup(t);
  write(box.path('auto-build-availability.json'), {
    schemaVersion: 1, checkedAt: '2000-01-01T00:00:00.000Z', ttlMs: 12 * HOUR, models: {},
  });
  write(box.path('auto-build-cooldowns.json'), '{ nope');
  const calls = [];
  const probe = async (options) => {
    calls.push(options);
    return { results: [] };
  };
  const before = tree(box.target);
  await assert.rejects(box.preflight({ probe }), /cannot be read/);
  assert.equal(calls.length, 0);
  assert.deepEqual(tree(box.target), before);
});

test('a v2 config still preflights', async (t) => {
  const box = setup(t, { config: { ...v3Config(), schemaVersion: 2 } });
  assert.ok(refs(await box.preflight()).length > 0);
});

test('CLI preflight prints JSON or text and checks --cwd', (t) => {
  const box = setup(t, { cooldowns: { 'provider:codex': lock('provider') } });
  const result = box.cli('preflight', '--json', '--flags', '--claude-only --dry-run', '--cwd', box.dir);
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.configHash, fileHash(box.path('auto-build.config.json')));
  assert.deepEqual(parsed.locks.map((entry) => entry.key), ['provider:codex']);
  for (const ref of refs(parsed)) assert.match(ref, /claude-/);

  const before = tree(box.target);
  const text = box.cli('preflight');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^preflight \d{4}-/);
  assert.deepEqual(json(box.path('auto-build.config.json')), JSON.parse(before['auto-build.config.json']));

  const missing = box.cli('preflight', '--cwd', path.join(box.dir, 'missing'));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--cwd is not a directory/);
});

test('--audit-only normalizes to --review with a deprecation warning, including in resume state', async (t) => {
  const box = setup(t);
  write(path.join(box.dir, '.claude', 'auto-build-state.json'), { flags: ['--audit-only', '--budget', '--review'] });
  const result = await box.preflight({ flags: '--audit-only --fast --resume' });
  assert.deepEqual(result.flags, ['--review', '--fast', '--resume']);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.includes('--audit-only is deprecated; use --review'));
  assert.deepEqual(result.resume.state.flags, ['--review', '--budget']);
  assert.match(formatPreflight(result), /^warning: --audit-only is deprecated; use --review$/m);

  const review = await box.preflight({ flags: '--review --fast --resume' });
  assert.deepEqual(review.flags, ['--review', '--fast', '--resume']);
  assert.ok(!review.warnings.some((warning) => warning.includes('--audit-only')));

  const formattedErr = formatPreflight({ ...review, errors: ['incompatible flags'] });
  assert.match(formattedErr, /^error: incompatible flags$/m);
});

test('--audit preserves active build state/plan, rejects incompatible flags, and validates --live URLs', async (t) => {
  const box = setup(t);
  const state = path.join(box.dir, '.claude', 'auto-build-state.json');
  const plan = path.join(box.dir, '.claude', 'auto-build-plan.md');
  write(state, { remaining: ['2'] });
  fs.writeFileSync(plan, '# active plan\n## Waves\n- Wave 1: a.mjs - x\n');

  const ok = await box.preflight({ flags: '--audit --live=http://localhost:3000' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.saved.stashed, null, '--audit must not stash active build state');
  assert.ok(fs.existsSync(state) && fs.existsSync(plan));

  const okHttps = await box.preflight({ flags: '--audit=ui,security --live=https://example.com:8443/app' });
  assert.deepEqual(okHttps.errors, []);

  for (const badFlags of [
    '--audit --review',
    '--audit --audit-only',
    '--audit --commit',
    '--audit --plan-only',
    '--audit --resume',
    '--audit --no-audit',
    '--audit=',
    '--audit=correctness,notalens',
    '--live=http://localhost:3000',
    '--audit --live',
    '--audit --live=file:///etc/passwd',
    '--audit --live=javascript:alert(1)',
    '--audit --live=data:text/html,hi',
  ]) {
    const res = await box.preflight({ flags: badFlags });
    assert.ok(res.errors.length > 0, `expected error for "${badFlags}"`);
    assert.equal(res.saved.stashed, null, `invalid flags "${badFlags}" must not stash active run`);
    assert.ok(fs.existsSync(state) && fs.existsSync(plan), `invalid flags "${badFlags}" left state/plan intact`);
  }

  const cliErr = box.cli('preflight', '--json', '--flags', '--audit --commit', '--cwd', box.dir);
  assert.equal(cliErr.status, 2);
  assert.ok(JSON.parse(cliErr.stdout).errors.length > 0);
});

test('path-scoped lessons filter against git baseline and plan paths and report lessons: matched/total', { skip: !GIT && 'git is not installed' }, async (t) => {
  const box = setup(t, { git: true });
  const repo = path.join(box.dir, 'scoped-repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  const git = (...args) => spawnSync(GIT, args, { cwd: repo, env: box.env, encoding: 'utf8' });
  assert.equal(git('init', '-q').status, 0);
  assert.equal(git('config', 'user.email', 'test@users.noreply.github.com').status, 0);
  assert.equal(git('config', 'user.name', 'Test').status, 0);
  fs.writeFileSync(path.join(repo, 'hooks', 'pre-tool-use.mjs'), '// hook\n');
  fs.writeFileSync(path.join(repo, 'lib', 'policy.mjs'), '// policy\n');
  assert.equal(git('add', '.').status, 0);
  assert.equal(git('commit', '-q', '-m', 'init').status, 0);

  fs.writeFileSync(path.join(repo, '.claude', 'auto-build-lessons.md'), [
    '# Lessons',
    '- 2026-12-01 global rule stays always included',
    '- 2026-12-02 [hooks/**] hooks never import lib',
    '- 2026-12-03 [applies-to: lib/policy.mjs] policy stays ratchet-only',
    '- 2026-12-04 [Step 5] bracketed prose tag stays global',
  ].join('\n') + '\n');

  // Clean working tree + no plan -> falls back to global lessons only (2/4).
  const cleanRes = await box.preflight({ cwd: repo });
  assert.equal(cleanRes.lessonsMeta.matched, 2);
  assert.equal(cleanRes.lessonsMeta.total, 4);
  assert.deepEqual(cleanRes.lessons, [
    '2026-12-01 global rule stays always included',
    '2026-12-04 [Step 5] bracketed prose tag stays global',
  ]);
  assert.match(formatPreflight(cleanRes), /^lessons: 2\/4$/m);

  // Touching hooks/pre-tool-use.mjs includes the hooks/** lesson (3/4).
  fs.writeFileSync(path.join(repo, 'hooks', 'pre-tool-use.mjs'), '// hook updated\n');
  const hookRes = await box.preflight({ cwd: repo });
  assert.equal(hookRes.lessonsMeta.matched, 3);
  assert.equal(hookRes.lessonsMeta.total, 4);
  assert.ok(hookRes.lessons.some((l) => l.includes('hooks never import lib')));
  assert.equal(hookRes.lessons.some((l) => l.includes('policy stays ratchet-only')), false);
  assert.match(formatPreflight(hookRes), /^lessons: 3\/4$/m);

  // Referencing lib/policy.mjs in auto-build-plan.md includes the policy lesson too (4/4).
  fs.writeFileSync(path.join(repo, '.claude', 'auto-build-plan.md'), '## Waves\n- Wave 1: `lib/policy.mjs` - tighten\n');
  const planRes = await box.preflight({ cwd: repo });
  assert.equal(planRes.lessonsMeta.matched, 4);
  assert.equal(planRes.lessonsMeta.total, 4);
  assert.ok(planRes.lessons.some((l) => l.includes('policy stays ratchet-only')));
  assert.match(formatPreflight(planRes), /^lessons: 4\/4$/m);
});
