// Symlink-safe saved runs & lessons inspection and cleanup behind `t3-auto-build runs` and `lessons`.
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../hooks/_shared.mjs';
import { CliError } from './paths.mjs';
import { parseLessonEntry } from './policy.mjs';

const SAVED_REL = path.join('.claude', 'auto-build-saved');
const LESSONS_FILE = 'auto-build-lessons.md';
const STATE_FILE = 'auto-build-state.json';
const PLAN_FILE = 'auto-build-plan.md';
const SAVED_ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-\d{1,4})?$/;

const byIdDescending = (a, b) => b.localeCompare(a, 'en', { numeric: true });
const clean = (text, max = 200) => String(text).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max);

function safeClaudeDir(cwd) {
  const root = fs.realpathSync(cwd);
  const claude = path.join(root, '.claude');
  const stat = fs.lstatSync(claude, { throwIfNoEntry: false });
  if (!stat) return { root, claude, exists: false };
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(claude) !== claude) {
    throw new CliError(`${claude} is a symlink or resolves outside ${root}; refusing to use it`);
  }
  return { root, claude, exists: true };
}

function safeSavedDir(cwd) {
  const { root, claude, exists } = safeClaudeDir(cwd);
  const saved = path.join(claude, 'auto-build-saved');
  if (!exists) return { root, saved, exists: false };
  const stat = fs.lstatSync(saved, { throwIfNoEntry: false });
  if (!stat) return { root, saved, exists: false };
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(saved) !== saved) {
    throw new CliError(`${saved} is a symlink or resolves outside ${root}; refusing to use it`);
  }
  return { root, saved, exists: true };
}

function safeRegularFile(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, stat: null };
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== file) {
    throw new CliError(`${file} is a symlink or not a regular file; refusing to use it`);
  }
  return { file, stat };
}

export function listRuns({ cwd = process.cwd() } = {}) {
  const { saved, exists } = safeSavedDir(cwd);
  if (!exists) return { cwd, runs: [] };
  const ids = fs.readdirSync(saved, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && SAVED_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort(byIdDescending);
  const runs = ids.map((id) => {
    const dir = path.join(saved, id);
    let remaining = null;
    try {
      const { file, stat } = safeRegularFile(dir, STATE_FILE);
      if (stat) {
        const state = readJson(file);
        if (Array.isArray(state?.remaining)) remaining = state.remaining.length;
      }
    } catch {
      // Unreadable or non-regular state shown without count.
    }
    const planStat = fs.lstatSync(path.join(dir, PLAN_FILE), { throwIfNoEntry: false });
    return { id, remaining, plan: Boolean(planStat && !planStat.isSymbolicLink() && planStat.isFile()) };
  });
  return { cwd, runs };
}

export function showRun({ cwd = process.cwd(), id } = {}) {
  if (!id || !SAVED_ID.test(id)) {
    throw new CliError(`invalid saved run id "${clean(id ?? '', 64)}"`, 2);
  }
  const { saved, exists } = safeSavedDir(cwd);
  const dir = path.join(saved, id);
  const stat = exists ? fs.lstatSync(dir, { throwIfNoEntry: false }) : null;
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || fs.realpathSync(dir) !== dir) {
    throw new CliError(`saved run not found: ${id}`, 1);
  }
  const stateInfo = safeRegularFile(dir, STATE_FILE);
  const planInfo = safeRegularFile(dir, PLAN_FILE);
  let state = null;
  if (stateInfo.stat) {
    try {
      state = readJson(stateInfo.file);
    } catch (error) {
      state = { error: `unreadable (${error.code ?? error.name})` };
    }
  }
  const plan = planInfo.stat ? fs.readFileSync(planInfo.file, 'utf8') : null;
  return { cwd, id, state, plan };
}

export function cleanRuns({ cwd = process.cwd() } = {}) {
  const { saved, exists } = safeSavedDir(cwd);
  if (!exists) return { cwd, removed: [] };
  const ids = fs.readdirSync(saved, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && SAVED_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort(byIdDescending);
  const removed = [];
  for (const id of ids) {
    const dir = path.join(saved, id);
    if (fs.realpathSync(dir) !== dir) {
      throw new CliError(`${dir} resolves outside ${saved}; refusing to delete it`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(id);
  }
  return { cwd, removed };
}

export function listLessons({ cwd = process.cwd() } = {}) {
  const { claude, exists } = safeClaudeDir(cwd);
  const file = path.join(claude, LESSONS_FILE);
  if (!exists) return { cwd, file, lessons: [], items: [] };
  const info = safeRegularFile(claude, LESSONS_FILE);
  if (!info.stat) return { cwd, file, lessons: [], items: [] };
  const lessons = fs.readFileSync(info.file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('- '))
    .map((line) => clean(line.slice(2), 200))
    .filter(Boolean);
  const items = lessons.map((raw) => {
    const { date, scopes, text, scoped } = parseLessonEntry(raw);
    return { raw, date, scopes, text, scoped };
  });
  return { cwd, file, lessons, items };
}

export function clearLessons({ cwd = process.cwd() } = {}) {
  const { claude, exists } = safeClaudeDir(cwd);
  const file = path.join(claude, LESSONS_FILE);
  if (!exists) return { cwd, file, cleared: false };
  const info = safeRegularFile(claude, LESSONS_FILE);
  if (!info.stat) return { cwd, file, cleared: false };
  fs.unlinkSync(info.file);
  return { cwd, file, cleared: true };
}

export function formatRunsList(result) {
  if (!result.runs.length) return `saved runs (${SAVED_REL}): none`;
  return [
    `saved runs (${result.runs.length}):`,
    ...result.runs.map((r) => `  ${r.id} (${r.remaining ?? '?'} remaining${r.plan ? ', plan' : ''})`),
  ].join('\n');
}

export function formatRunShow(result) {
  const lines = [`saved run ${result.id}:`];
  lines.push(`state: ${result.state ? JSON.stringify(result.state) : 'none'}`);
  if (result.plan !== null) lines.push('plan:', result.plan.trimEnd());
  else lines.push('plan: none');
  return lines.join('\n');
}

export function formatRunsClean(result) {
  return result.removed.length
    ? `removed ${result.removed.length} saved run(s): ${result.removed.join(', ')}`
    : 'no saved runs to remove';
}

export function formatLessonsList(result) {
  if (!result.lessons.length) return 'lessons: none';
  const items = Array.isArray(result.items) && result.items.length === result.lessons.length
    ? result.items
    : result.lessons.map(parseLessonEntry);
  return [
    `lessons (${result.lessons.length}):`,
    ...items.map((item) => {
      const tag = item.scoped ? `[${item.scopes.join(', ')}]` : '[global]';
      const datePrefix = item.date ? `${item.date} ` : '';
      return `  - ${tag} ${datePrefix}${item.text}`;
    }),
  ].join('\n');
}

export function formatLessonsClear(result) {
  return result.cleared ? `cleared ${result.file}` : 'no lessons file to clear';
}
