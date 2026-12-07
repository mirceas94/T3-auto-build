import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  cleanRuns, clearLessons, listLessons, listRuns, showRun,
} from '../lib/runs.mjs';
import { sandbox, write } from './helpers.mjs';

const ID_1 = '2026-12-01T10-00-00-000Z';
const ID_2 = '2026-12-05T14-30-00-000Z';

test('runs list, show, and clean inspect and prune saved runs (and CLI defaults to list)', (t) => {
  const box = sandbox(t);
  assert.deepEqual(listRuns({ cwd: box.dir }).runs, []);

  const saved = path.join(box.dir, '.claude', 'auto-build-saved');
  write(path.join(saved, ID_1, 'auto-build-state.json'), { remaining: ['wave 2'] });
  write(path.join(saved, ID_2, 'auto-build-state.json'), { remaining: ['wave 1', 'wave 2'] });
  write(path.join(saved, ID_2, 'auto-build-plan.md'), '# plan 2\n');
  write(path.join(saved, 'unrelated-dir', 'keep.txt'), 'keep');

  const listed = listRuns({ cwd: box.dir });
  assert.deepEqual(listed.runs, [
    { id: ID_2, remaining: 2, plan: true },
    { id: ID_1, remaining: 1, plan: false },
  ]);

  // Bare `runs` and `runs --json` default to `runs list`.
  const cliDefault = box.cli('runs', '--cwd', box.dir, '--json');
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  assert.equal(JSON.parse(cliDefault.stdout).runs.length, 2);

  const shown = box.cli('runs', 'show', ID_2, '--cwd', box.dir, '--json');
  assert.equal(shown.status, 0, shown.stderr);
  const parsedShow = JSON.parse(shown.stdout);
  assert.equal(parsedShow.id, ID_2);
  assert.deepEqual(parsedShow.state.remaining, ['wave 1', 'wave 2']);
  assert.equal(parsedShow.plan, '# plan 2\n');

  assert.equal(box.cli('runs', 'show', '../escape', '--cwd', box.dir).status, 2);
  assert.equal(box.cli('runs', 'show', '2026-01-01T00-00-00-000Z', '--cwd', box.dir).status, 1);

  const cleaned = cleanRuns({ cwd: box.dir });
  assert.deepEqual(cleaned.removed, [ID_2, ID_1]);
  assert.deepEqual(listRuns({ cwd: box.dir }).runs, []);
  assert.equal(fs.existsSync(path.join(saved, 'unrelated-dir', 'keep.txt')), true, 'non-saved dirs untouched');
});

test('lessons list and clear inspect and unlink lessons (and CLI defaults to list)', (t) => {
  const box = sandbox(t);
  assert.deepEqual(listLessons({ cwd: box.dir }).lessons, []);

  const lessonsPath = path.join(box.dir, '.claude', 'auto-build-lessons.md');
  write(lessonsPath, '# Lessons\n- 2026-12-07 first lesson\n- 2026-12-07 second lesson\n');

  const cliDefault = box.cli('lessons', '--cwd', box.dir, '--json');
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  assert.deepEqual(JSON.parse(cliDefault.stdout).lessons, [
    '2026-12-07 first lesson',
    '2026-12-07 second lesson',
  ]);

  const cleared = box.cli('lessons', 'clear', '--cwd', box.dir, '--json');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).cleared, true);
  assert.equal(fs.existsSync(lessonsPath), false);
  assert.equal(clearLessons({ cwd: box.dir }).cleared, false);
});

test('runs and lessons refuse symlinked .claude / auto-build-saved directories', (t) => {
  const box = sandbox(t);
  const outside = path.join(box.dir, 'outside');
  write(path.join(outside, ID_1, 'auto-build-state.json'), { remaining: [] });
  write(path.join(outside, 'auto-build-lessons.md'), '- secret\n');
  const project = path.join(box.dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(project, '.claude'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }

  assert.throws(() => listRuns({ cwd: project }), /symlink|outside/);
  assert.throws(() => showRun({ cwd: project, id: ID_1 }), /symlink|outside/);
  assert.throws(() => cleanRuns({ cwd: project }), /symlink|outside/);
  assert.throws(() => listLessons({ cwd: project }), /symlink|outside/);
  assert.throws(() => clearLessons({ cwd: project }), /symlink|outside/);
  assert.equal(fs.existsSync(path.join(outside, ID_1, 'auto-build-state.json')), true);
  assert.equal(fs.existsSync(path.join(outside, 'auto-build-lessons.md')), true);
});
