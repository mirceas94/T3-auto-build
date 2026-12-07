import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { which } from '../hooks/_shared.mjs';
import { ALL_LENSES, computeAuditScope, formatAuditScope } from '../lib/audit-scope.mjs';
import { CliError } from '../lib/paths.mjs';
import { sandbox, write } from './helpers.mjs';

const GIT = which('git');
const lensIds = (res) => res.lenses.map((l) => l.id);
const skippedIds = (res) => res.skipped.map((s) => s.id);

test('library fixture detects api + deps + docs without ui or cli', (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'lib-pkg');
  write(path.join(repo, 'package.json'), { name: 'my-lib', main: 'src/index.mjs', exports: './src/index.mjs' });
  write(path.join(repo, 'src', 'index.mjs'), 'export const add = (a, b) => a + b;\n');
  write(path.join(repo, 'test', 'index.test.mjs'), 'import { add } from "../src/index.mjs";\n');
  write(path.join(repo, 'README.md'), '# my-lib\n');
  write(path.join(repo, '.editorconfig'), 'root = true\n');
  write(path.join(repo, '.claude', 'repo-profile.md'), '# profile\n');

  const res = computeAuditScope({ cwd: repo });
  assert.equal(res.scope, '.');
  assert.ok(res.projectTypes.includes('library'));
  for (const id of ['correctness', 'security', 'tests', 'maintainability', 'api', 'deps', 'docs']) {
    assert.ok(lensIds(res).includes(id), `missing ${id}`);
  }
  assert.ok(!lensIds(res).includes('ui'));
  assert.ok(!lensIds(res).includes('cli'));
  assert.ok(skippedIds(res).includes('ui'));
  assert.ok(skippedIds(res).includes('cli'));
  assert.equal(res.lenses.length + res.skipped.length, ALL_LENSES.length);
  assert.ok(res.conventions.includes('.editorconfig'));
  assert.ok(res.conventions.includes('.claude/repo-profile.md'));
  assert.match(formatAuditScope(res), /^audit-scope \. \(library\)/);
});

test('CLI fixture detects cli + ops without ui', (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'cli-app');
  write(path.join(repo, 'package.json'), { name: 'my-cli', bin: { mycli: 'bin/cli.mjs' } });
  write(path.join(repo, 'bin', 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("hi");\n');
  write(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\n');

  const res = computeAuditScope({ cwd: repo });
  assert.ok(res.projectTypes.includes('cli'));
  assert.ok(lensIds(res).includes('cli'));
  assert.ok(lensIds(res).includes('ops'));
  assert.ok(!lensIds(res).includes('ui'));
  assert.ok(res.groups.some((g) => g.id === 'G5' && g.lenses.includes('cli')));
});

test('web app fixture detects ui, api, data, performance and caps groups', (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'web-app');
  write(path.join(repo, 'package.json'), {
    name: 'web',
    dependencies: { react: '^19.0.0', express: '^5.0.0', prisma: '^6.0.0' },
  });
  write(path.join(repo, 'src', 'App.tsx'), 'export function App() { return <main />; }\n');
  write(path.join(repo, 'prisma', 'schema.prisma'), 'model User { id Int @id }\n');
  write(path.join(repo, 'eslint.config.mjs'), 'export default [];\n');

  const res = computeAuditScope({ cwd: repo });
  for (const id of ['ui', 'api', 'data', 'performance', 'deps']) {
    assert.ok(lensIds(res).includes(id), `expected ${id}`);
  }
  assert.ok(res.groups.length <= 6);
  assert.ok(res.conventions.includes('eslint.config.mjs'));

  const budgetRes = computeAuditScope({ cwd: repo, budget: true });
  assert.ok(budgetRes.groups.length <= 3, `expected <=3 groups in budget, got ${budgetRes.groups.length}`);
  assert.deepEqual(budgetRes.groups.map((g) => g.id), ['G1', 'G2', 'G3']);
});

test('mobile fixture detects mobile projectType and ui lens', (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'mobile-app');
  write(path.join(repo, 'pubspec.yaml'), 'name: my_flutter_app\n');
  write(path.join(repo, 'android', 'app', 'build.gradle'), '// gradle\n');
  write(path.join(repo, 'lib', 'main.dart'), 'void main() {}\n');

  const res = computeAuditScope({ cwd: repo });
  assert.ok(res.projectTypes.includes('mobile'));
  assert.ok(lensIds(res).includes('ui'));
  assert.ok(lensIds(res).includes('deps'));
});

test('monorepo fixture supports --path scoping and coverage reporting', { skip: !GIT && 'git is not installed' }, (t) => {
  const box = sandbox(t);
  const repo = path.join(box.dir, 'monorepo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(spawnSync(GIT, ['-C', repo, 'init', '-q'], { env: box.env }).status, 0);
  write(path.join(repo, 'package.json'), { name: 'root', private: true });
  write(path.join(repo, 'packages', 'web', 'package.json'), { name: 'web', dependencies: { vue: '^3.5.0' } });
  write(path.join(repo, 'packages', 'web', 'App.vue'), '<template><div/></template>\n');
  write(path.join(repo, 'packages', 'core', 'package.json'), { name: 'core', main: 'index.mjs' });
  write(path.join(repo, 'packages', 'core', 'index.mjs'), 'export const v = 1;\n');
  // Create 35 files inside core to verify --budget cap (30 files) leaves unassigned reported.
  for (let i = 0; i < 35; i += 1) {
    write(path.join(repo, 'packages', 'core', 'mod', `f${i}.mjs`), `export const x${i} = ${i};\n`);
  }

  const rootRes = computeAuditScope({ cwd: repo });
  assert.ok(rootRes.projectTypes.includes('monorepo'));
  assert.ok(lensIds(rootRes).includes('ui'));

  const coreOnly = computeAuditScope({ cwd: repo, path: 'packages/core', budget: true });
  assert.equal(coreOnly.scope, 'packages/core');
  assert.ok(!lensIds(coreOnly).includes('ui'));
  assert.ok(coreOnly.coverage.totalFiles >= 36);
  assert.ok(coreOnly.coverage.assignedFiles <= 30 * coreOnly.groups.length);
  // Every group honors budget cap of 30 files.
  for (const g of coreOnly.groups) assert.ok(g.files.length <= 30);
});

test('symlink escape and --path escape are rejected or skipped safely', (t) => {
  const box = sandbox(t);
  const outside = path.join(box.dir, 'outside');
  write(path.join(outside, 'secret.js'), 'export const s = 1;\n');
  const repo = path.join(box.dir, 'repo');
  write(path.join(repo, 'src', 'ok.js'), 'export const a = 1;\n');

  assert.throws(() => computeAuditScope({ cwd: repo, path: '../outside' }), (e) => e instanceof CliError && e.exitCode === 1);
  assert.throws(() => computeAuditScope({ cwd: repo, path: outside }), (e) => e instanceof CliError && e.exitCode === 1);

  try {
    fs.symlinkSync(outside, path.join(repo, 'linked'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }
  assert.throws(() => computeAuditScope({ cwd: repo, path: 'linked' }), (e) => e instanceof CliError && e.exitCode === 1);

  const res = computeAuditScope({ cwd: repo });
  assert.ok(!res.groups.flatMap((g) => g.files).some((f) => f.includes('linked') || f.includes('secret')));
});

test('--lenses overrides detection and rejects unknown ids with exit 1; non-git dir falls back cleanly', (t) => {
  const box = sandbox(t);
  const nonGit = path.join(box.dir, 'plain-dir');
  write(path.join(nonGit, 'app.mjs'), 'export const x = 1;\n');

  const ok = box.cli('audit-scope', '--cwd', nonGit, '--lenses', 'correctness,security', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout);
  assert.deepEqual(lensIds(parsed), ['correctness', 'security']);
  assert.equal(parsed.skipped.length, ALL_LENSES.length - 2);
  assert.ok(parsed.notes?.some((n) => /churn unavailable/i.test(n)));

  const bad = box.cli('audit-scope', '--cwd', nonGit, '--lenses', 'correctness,madeup');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown lens id/);
});

test('audit-scope falls back to walk when cwd is inside a gitignored directory', { skip: !GIT && 'git is not installed' }, (t) => {
  const box = sandbox(t);
  const parentRepo = path.join(box.dir, 'parent');
  fs.mkdirSync(parentRepo, { recursive: true });
  assert.equal(spawnSync(GIT, ['-C', parentRepo, 'init', '-q'], { env: box.env }).status, 0);
  write(path.join(parentRepo, '.gitignore'), 'ignored-proj/\n');
  const ignoredProj = path.join(parentRepo, 'ignored-proj');
  write(path.join(ignoredProj, 'package.json'), { name: 'ignored-lib', main: 'index.mjs' });
  write(path.join(ignoredProj, 'index.mjs'), 'export const a = 1;\n');

  const res = computeAuditScope({ cwd: ignoredProj });
  assert.equal(res.coverage.totalFiles, 2);
  assert.ok(lensIds(res).includes('api'));
});
