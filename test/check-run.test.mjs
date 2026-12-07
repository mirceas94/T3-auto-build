import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { which } from '../hooks/_shared.mjs';
import { checkDiff, checkPlan, formatCheckDiff, formatCheckPlan, parsePorcelainLine } from '../lib/check-run.mjs';
import { CliError } from '../lib/paths.mjs';
import { sandbox, write } from './helpers.mjs';

const GIT = which('git');

const VALID_PLAN = [
  '# Task: add feature',
  '## Waves',
  '- Wave 1: lib/a.mjs - base types',
  '- Wave 2a: lib/b.mjs, lib/c.mjs - core part 1',
  '- Wave 2b: lib/d.mjs - core part 2',
  '## Contracts',
  '- lib/a.mjs exports foo()',
  '## Edge cases',
  '- empty input returns []',
  '## Tests',
  '- node --test test/a.test.mjs',
].join('\n') + '\n';

test('checkPlan accepts valid L2/L3 plans and rejects missing headings, line caps, empty waves, and overlaps', (t) => {
  const box = sandbox(t);
  const planFile = path.join(box.dir, '.claude', 'auto-build-plan.md');

  const missing = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(missing.ok, false);
  assert.match(missing.findings[0], /plan file not found/);

  write(planFile, VALID_PLAN);
  const ok = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(ok.ok, true);
  assert.equal(ok.waves, 3);
  assert.deepEqual(ok.findings, []);
  assert.match(formatCheckPlan(ok), /^check-plan OK \(L2:/);

  // Exceeds L2 cap (40) but fits L3 cap (60).
  const fortyFive = `${VALID_PLAN}${'- extra note\n'.repeat(35)}`;
  write(planFile, fortyFive);
  const overL2 = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(overL2.ok, false);
  assert.ok(overL2.findings.some((f) => /exceeding L2 cap of 40/.test(f)));
  assert.equal(checkPlan({ cwd: box.dir, level: 'L3' }).ok, true);

  // Missing headings & empty waves.
  write(planFile, '# Task\n## Waves\n## Contracts\n');
  const incomplete = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(incomplete.ok, false);
  assert.ok(incomplete.findings.some((f) => /## Edge cases/.test(f)));
  assert.ok(incomplete.findings.some((f) => /## Tests/.test(f)));
  assert.ok(incomplete.findings.some((f) => /at least one/.test(f)));

  // Parallel builder file overlap in same wave.
  write(planFile, [
    '# Task',
    '## Waves',
    '- Wave 2a: lib/shared.mjs, lib/a.mjs - builder 1',
    '- Wave 2b: ./lib/shared.mjs, lib/b.mjs - builder 2',
    '## Contracts',
    '- ok',
    '## Edge cases',
    '- ok',
    '## Tests',
    '- ok',
  ].join('\n'));
  const overlap = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(overlap.ok, false);
  assert.ok(overlap.findings.some((f) => /Wave 2 parallel file overlap.*lib\/shared\.mjs/.test(f)));
  assert.match(formatCheckPlan(overlap), /check-plan FAILED/);

  assert.throws(() => checkPlan({ cwd: box.dir, level: 'L1' }), (e) => e instanceof CliError && e.exitCode === 2);

  // Indented parallel builder sub-bullets under a wave work both with empty parent and summary parent; (none) fails.
  write(planFile, [
    '# Task',
    '## Waves',
    '- Wave 1: lib/a.mjs - base',
    '- Wave 2:',
    '  - Builder A: lib/b.mjs - ui',
    '  - Builder B: lib/c.mjs - core',
    '- Wave 3: lib/d.mjs, lib/e.mjs - parallel tests',
    '  - Tester A: lib/d.mjs - unit',
    '  - Tester B: lib/e.mjs - e2e',
    '## Contracts',
    '- ok',
    '## Edge cases',
    '- ok',
    '## Tests',
    '- ok',
  ].join('\n'));
  assert.equal(checkPlan({ cwd: box.dir, level: 'L2' }).ok, true);

  write(planFile, '# Task\n## Waves\n- Wave 1: (none) - goal\n## Contracts\n- ok\n## Edge cases\n- ok\n## Tests\n- ok\n');
  const emptyFiles = checkPlan({ cwd: box.dir, level: 'L2' });
  assert.equal(emptyFiles.ok, false);
  assert.ok(emptyFiles.findings.some((f) => /Wave 1 has no files/.test(f)));
});

test('parsePorcelainLine handles regular changes, untracked files, renames, typechange T, and rejects plain paths', () => {
  assert.deepEqual(parsePorcelainLine(' M lib/a.mjs'), { status: ' M', paths: ['lib/a.mjs'] });
  assert.deepEqual(parsePorcelainLine(' T lib/a.mjs'), { status: ' T', paths: ['lib/a.mjs'] });
  assert.deepEqual(parsePorcelainLine('T  lib/a.mjs'), { status: 'T ', paths: ['lib/a.mjs'] });
  assert.deepEqual(parsePorcelainLine('?? nested/dir/café.txt'), { status: '??', paths: ['nested/dir/café.txt'] });
  assert.deepEqual(parsePorcelainLine('R  old/a.mjs -> new/b.mjs'), { status: 'R ', paths: ['old/a.mjs', 'new/b.mjs'] });
  assert.equal(parsePorcelainLine('lib/foo.mjs'), null);
  assert.equal(parsePorcelainLine('nonexistent.json'), null);
});

test('checkDiff enforces owned + baseline paths including untracked nested files, non-ASCII names, and renames', { skip: !GIT && 'git is not installed' }, (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync(GIT, ['-C', repo, 'init', '-q'], { env: box.env }).status, 0);
  assert.equal(spawnSync(GIT, ['-C', repo, 'config', 'user.email', 't'], { env: box.env }).status, 0);
  assert.equal(spawnSync(GIT, ['-C', repo, 'config', 'user.name', 't'], { env: box.env }).status, 0);

  write(path.join(repo, 'base.txt'), 'v1\n');
  write(path.join(repo, 'old.txt'), 'move me\n');
  assert.equal(spawnSync(GIT, ['-C', repo, 'add', '.'], { env: box.env }).status, 0);
  assert.equal(spawnSync(GIT, ['-C', repo, 'commit', '-q', '-m', 'init'], { env: box.env }).status, 0);

  // Pre-existing baseline change.
  write(path.join(repo, 'base.txt'), 'v2\n');
  const baselineJson = JSON.stringify([' M base.txt']);

  // New nested untracked files (verified expanded with -uall) and non-ASCII filename.
  write(path.join(repo, 'nested', 'sub', 'owned.mjs'), 'export const x = 1;\n');
  write(path.join(repo, 'nested', 'sub', 'café.mjs'), 'export const y = 2;\n');

  const ok = checkDiff({
    cwd: repo,
    owned: ['nested/sub/owned.mjs,nested/sub/café.mjs'],
    baseline: baselineJson,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.unauthorized, []);
  assert.match(formatCheckDiff(ok), /^check-diff OK/);

  // Unauthorized file + staged rename (source not owned).
  write(path.join(repo, 'nested', 'sub', 'rogue.mjs'), 'nope\n');
  assert.equal(spawnSync(GIT, ['-C', repo, 'mv', 'old.txt', 'moved.txt'], { env: box.env }).status, 0);

  const fail = checkDiff({
    cwd: repo,
    owned: ['nested/sub/owned.mjs', 'nested/sub/café.mjs', 'moved.txt'],
    baseline: baselineJson,
  });
  assert.equal(fail.ok, false);
  const badPaths = fail.unauthorized.map((u) => u.path);
  assert.ok(badPaths.includes('nested/sub/rogue.mjs'));
  assert.ok(badPaths.includes('old.txt'), 'rename source path must be flagged when not owned');
  assert.ok(!badPaths.includes('moved.txt'));
  assert.match(formatCheckDiff(fail), /check-diff FAILED/);
});

test('CLI check-plan and check-diff support repeatable --owned, --json, and exit codes 0/1/2', { skip: !GIT && 'git is not installed' }, (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync(GIT, ['-C', repo, 'init', '-q'], { env: box.env }).status, 0);

  write(path.join(repo, '.claude', 'auto-build-plan.md'), VALID_PLAN);
  const planOk = box.cli('check-plan', '--cwd', repo, '--level', 'L2', '--json');
  assert.equal(planOk.status, 0, planOk.stderr);
  assert.equal(JSON.parse(planOk.stdout).ok, true);

  write(path.join(repo, '.claude', 'auto-build-plan.md'), '# bad plan\n');
  const planFail = box.cli('check-plan', '--cwd', repo);
  assert.equal(planFail.status, 1);

  fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
  write(path.join(repo, 'a.mjs'), '1');
  write(path.join(repo, 'b.mjs'), '2');
  const diffOk = box.cli('check-diff', '--cwd', repo, '--owned', 'a.mjs', '--owned', 'b.mjs', '--json');
  assert.equal(diffOk.status, 0, diffOk.stderr);
  assert.equal(JSON.parse(diffOk.stdout).ok, true);

  const diffFail = box.cli('check-diff', '--cwd', repo, '--owned', 'a.mjs');
  assert.equal(diffFail.status, 1);
  assert.match(diffFail.stdout, /b\.mjs/);

  const missingOwned = box.cli('check-diff', '--cwd', repo);
  assert.equal(missingOwned.status, 2);

  const missingBaselineFile = box.cli('check-diff', '--cwd', repo, '--owned', 'a.mjs', '--baseline', 'nonexistent.json');
  assert.equal(missingBaselineFile.status, 2);
  assert.match(missingBaselineFile.stderr, /--baseline file not found/);

  // Regression: porcelain --baseline <file> preserves leading space on line 1 (" M b.mjs") and typechange " T".
  const baseFile = path.join(box.dir, 'baseline.txt');
  write(baseFile, ' M b.mjs\n?? c.mjs\n');
  const fromFile = checkDiff({ cwd: repo, owned: ['a.mjs'], baseline: baseFile, statusLines: [' M b.mjs', '?? a.mjs', ' T rogue.mjs'] });
  assert.equal(fromFile.ok, false);
  assert.deepEqual(fromFile.unauthorized.map((u) => u.path), ['rogue.mjs']);
});
