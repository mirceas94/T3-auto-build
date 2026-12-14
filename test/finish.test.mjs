import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { LEDGER_FILE, which } from '../hooks/_shared.mjs';
import { finishRun, formatFinish } from '../lib/finish.mjs';
import { CliError } from '../lib/paths.mjs';
import { resolveTiers, toConfig } from '../lib/plans.mjs';
import { summarizeStats } from '../lib/telemetry.mjs';
import { read, sandbox, write } from './helpers.mjs';

const GIT = which('git');
const NOW = Date.parse('2026-12-07T12:00:00Z');
const config = () => toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { preset: 'custom' });

test('finishRun records trace + run entries, appends up to 2 lessons (max 20), excludes in git, and cleans up on DONE', { skip: !GIT && 'git is not installed' }, (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config());
  const repo = path.join(box.dir, 'repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  assert.equal(spawnSync(GIT, ['init', '-q'], { cwd: repo, env: box.env }).status, 0);

  const stateFile = path.join(repo, '.claude', 'auto-build-state.json');
  const planFile = path.join(repo, '.claude', 'auto-build-plan.md');
  const lessonsFile = path.join(repo, '.claude', 'auto-build-lessons.md');
  write(stateFile, { remaining: [] });
  write(planFile, '# plan\n');
  const existingBullets = Array.from({ length: 19 }, (_, i) => `- 2026-11-01 old lesson ${i + 1}`);
  write(lessonsFile, ['# Lessons', ...existingBullets].join('\n') + '\n');

  const trace = [
    { step: 'triage', provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'low', outcome: 'ok', durationMs: 400 },
    { step: 'build', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', outcome: 'ok', durationMs: 2000 },
  ];
  const result = finishRun({
    configDir: box.target,
    cwd: repo,
    status: 'DONE',
    level: 'L2',
    shape: 'B',
    trace,
    lessons: ['lib/a.mjs: keep lock order\n\u0007', '--flag-like lesson', 'third lesson ignored'],
    now: NOW,
  });

  assert.equal(result.status, 'DONE');
  assert.equal(result.telemetryEnabled, true);
  assert.equal(result.tracesRecorded, 3);
  assert.deepEqual(result.lessonsAdded, [
    '- 2026-12-07 lib/a.mjs: keep lock order',
    '- 2026-12-07 --flag-like lesson',
  ]);
  assert.deepEqual(result.cleaned, [path.join('.claude', 'auto-build-state.json'), path.join('.claude', 'auto-build-plan.md')]);
  assert.deepEqual(result.warnings, []);

  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.existsSync(planFile), false);

  const lessonLines = read(lessonsFile).trimEnd().split('\n');
  assert.equal(lessonLines[0], '# Lessons');
  const bullets = lessonLines.filter((l) => l.startsWith('- '));
  assert.equal(bullets.length, 20);
  assert.equal(bullets[0], '- 2026-11-01 old lesson 2');
  assert.equal(bullets.at(-1), '- 2026-12-07 --flag-like lesson');

  assert.equal(spawnSync(GIT, ['check-ignore', '-q', '.claude/auto-build-lessons.md'], { cwd: repo, env: box.env }).status, 0);

  const stats = summarizeStats(box.target, { now: NOW + 1000 });
  assert.equal(stats.totalRuns, 1);
  assert.equal(stats.totalSteps, 2);
  assert.match(formatFinish(result), /^finish DONE: 3 trace\(s\) recorded, 2 lesson\(s\) added, 2 file\(s\) cleaned$/);
});

test('finishRun preserves state/plan for non-DONE statuses, skips lessons/cleanup for AUDIT, and aliases AUDIT_ONLY -> REVIEW', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config());
  const stateFile = path.join(box.dir, '.claude', 'auto-build-state.json');
  const planFile = path.join(box.dir, '.claude', 'auto-build-plan.md');
  write(stateFile, { remaining: ['2'] });
  write(planFile, '# plan\n');

  const auditRes = finishRun({
    configDir: box.target,
    cwd: box.dir,
    status: 'AUDIT',
    lessons: ['should not be written'],
    now: NOW,
  });
  assert.equal(auditRes.status, 'AUDIT');
  assert.deepEqual(auditRes.lessonsAdded, []);
  assert.deepEqual(auditRes.cleaned, []);
  assert.equal(fs.existsSync(path.join(box.dir, '.claude', 'auto-build-lessons.md')), false);
  assert.equal(fs.existsSync(stateFile), true);
  assert.equal(fs.existsSync(planFile), true);

  const aliasRes = finishRun({
    configDir: box.target,
    cwd: box.dir,
    status: 'AUDIT_ONLY',
    lessons: ['review lesson'],
    now: NOW,
  });
  assert.equal(aliasRes.status, 'REVIEW');
  assert.deepEqual(aliasRes.warnings, ['--status AUDIT_ONLY is deprecated; use REVIEW']);
  assert.equal(aliasRes.lessonsAdded.length, 1);
  assert.deepEqual(aliasRes.cleaned, []);
  assert.equal(fs.existsSync(stateFile), true);
});

test('finishRun honors telemetry.enabled: false and validates all inputs before side effects', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), { ...config(), telemetry: { enabled: false } });
  const stateFile = path.join(box.dir, '.claude', 'auto-build-state.json');
  write(stateFile, { remaining: [] });

  assert.throws(
    () => finishRun({ configDir: box.target, cwd: box.dir, status: 'DONE', trace: '[{bad' }),
    (error) => error instanceof CliError && error.exitCode === 2,
  );
  assert.throws(
    () => finishRun({ configDir: box.target, cwd: box.dir, status: 'DONE', trace: [{ step: 'build', effort: 'extreme' }] }),
    (error) => error instanceof CliError && error.exitCode === 2,
  );
  assert.equal(fs.existsSync(stateFile), true, 'invalid trace must not clean up state');

  const ok = finishRun({
    configDir: box.target,
    cwd: box.dir,
    status: 'DONE',
    trace: [{ step: 'build', model: 'gpt-6.1-sol', outcome: 'ok' }],
    now: NOW,
  });
  assert.equal(ok.telemetryEnabled, false);
  assert.equal(ok.tracesRecorded, 0);
  assert.equal(fs.existsSync(box.path(LEDGER_FILE)), false);
  assert.equal(fs.existsSync(stateFile), false);
});

test('finishRun refuses symlinked .claude directory without escaping cwd', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config());
  const outside = path.join(box.dir, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  write(path.join(outside, 'auto-build-state.json'), { keep: true });
  const project = path.join(box.dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(project, '.claude'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }

  assert.throws(
    () => finishRun({ configDir: box.target, cwd: project, status: 'DONE', lessons: ['escape'] }),
    /symlink|outside/,
  );
  assert.equal(fs.existsSync(box.path(LEDGER_FILE)), false, 'symlink escape must fail before recording telemetry');
  assert.equal(fs.existsSync(path.join(outside, 'auto-build-state.json')), true);
  assert.equal(fs.existsSync(path.join(outside, 'auto-build-lessons.md')), false);

  const blankDash = finishRun({ configDir: box.target, cwd: box.dir, status: 'STOPPED', lessons: ['- ', '  '], now: NOW });
  assert.deepEqual(blankDash.lessonsAdded, []);
});

test('CLI finish supports repeatable --lesson and --lesson=--value flags and --json output', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config());
  const stateFile = path.join(box.dir, '.claude', 'auto-build-state.json');
  write(stateFile, { remaining: [] });

  const res = box.cli(
    'finish',
    '--status', 'DONE',
    '--cwd', box.dir,
    '--level', 'L1',
    '--shape', 'A',
    '--trace', JSON.stringify([{ step: 'build', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', outcome: 'ok' }]),
    '--lesson', 'first lesson',
    '--lesson=--starts-with-dashes',
    '--json',
  );
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.status, 'DONE');
  assert.equal(parsed.tracesRecorded, 2);
  assert.equal(parsed.lessonsAdded.length, 2);
  assert.match(parsed.lessonsAdded[1], /--starts-with-dashes$/);
  assert.equal(fs.existsSync(stateFile), false);

  const bad = box.cli('finish', '--status', 'BOGUS');
  assert.equal(bad.status, 2);
  const missingVal = box.cli('finish', '--status', 'DONE', '--lesson');
  assert.equal(missingVal.status, 2);
});

test('finishRun preserves and normalizes path-scoped lesson prefixes', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config());
  const res = finishRun({
    configDir: box.target,
    cwd: box.dir,
    status: 'STOPPED',
    lessons: [
      '[hooks/**, lib\\policy.mjs] never import lib from hooks',
      '[applies-to: lib/preflight.mjs] keep preflight deterministic',
    ],
    now: NOW,
  });
  assert.deepEqual(res.lessonsAdded, [
    '- 2026-12-07 [hooks/**, lib/policy.mjs] never import lib from hooks',
    '- 2026-12-07 [lib/preflight.mjs] keep preflight deterministic',
  ]);
});
