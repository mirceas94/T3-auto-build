// Atomic Step 7 bookkeeping behind `t3-auto-build finish`: telemetry trace, symlink-safe lessons, and DONE cleanup.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isObject, parseJson } from '../hooks/_shared.mjs';
import { RUN_FILES_GLOB, repairExclude } from './gitexclude.mjs';
import { CliError } from './paths.mjs';
import { parseLessonEntry } from './policy.mjs';
import { recordTrace } from './telemetry.mjs';

export const FINISH_STATUSES = ['DONE', 'STOPPED', 'PLAN_ONLY', 'DRY_RUN', 'REVIEW', 'AUDIT'];
const STATUS_ALIASES = { AUDIT_ONLY: 'REVIEW' };
const LEVELS = ['L0', 'L1', 'L2', 'L3'];
const SHAPES = ['A', 'B'];
const EFFORTS = ['low', 'medium', 'high'];
const TEXT_FIELDS = ['step', 'provider', 'model', 'outcome', 'failoverFrom'];
const MAX_LESSONS_PER_RUN = 2;
const LESSONS_LIMIT = 20;
const LESSONS_FILE = 'auto-build-lessons.md';
const CLEANUP_FILES = ['auto-build-state.json', 'auto-build-plan.md'];

const cleanLine = (value, max = 200) => String(value).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max);

function normalizeStatus(status) {
  const raw = cleanLine(status ?? '', 40).toUpperCase();
  if (!raw) throw new CliError(`finish requires --status <${FINISH_STATUSES.join('|')}>`, 2);
  if (Object.hasOwn(STATUS_ALIASES, raw)) {
    const mapped = STATUS_ALIASES[raw];
    return { status: mapped, warning: `--status ${raw} is deprecated; use ${mapped}` };
  }
  if (!FINISH_STATUSES.includes(raw)) {
    throw new CliError(`invalid --status "${raw}"; use ${FINISH_STATUSES.join(', ')}`, 2);
  }
  return { status: raw, warning: null };
}

function validateTraceEntry(entry) {
  if (!isObject(entry)) throw new CliError('trace entry must be a JSON object', 2);
  const given = (name) => entry[name] !== undefined && entry[name] !== null && entry[name] !== '';
  if (given('ts') && Number.isNaN(Date.parse(entry.ts))) throw new CliError('invalid ts; use an ISO time', 2);
  if (given('level') && !LEVELS.some((c) => c.toLowerCase() === String(entry.level).trim().toLowerCase())) {
    throw new CliError(`invalid level "${cleanLine(entry.level, 40)}"; use ${LEVELS.join(', ')}`, 2);
  }
  if (given('shape') && !SHAPES.some((c) => c.toLowerCase() === String(entry.shape).trim().toLowerCase())) {
    throw new CliError(`invalid shape "${cleanLine(entry.shape, 40)}"; use ${SHAPES.join(', ')}`, 2);
  }
  if (given('effort') && !EFFORTS.some((c) => c.toLowerCase() === String(entry.effort).trim().toLowerCase())) {
    throw new CliError(`invalid effort "${cleanLine(entry.effort, 40)}"; use ${EFFORTS.join(', ')}`, 2);
  }
  let hasContent = false;
  for (const name of TEXT_FIELDS) {
    if (!given(name)) continue;
    if (typeof entry[name] !== 'string') throw new CliError(`invalid ${name}; use text`, 2);
    const cleaned = cleanLine(entry[name], 120);
    if (cleaned && ['step', 'model', 'outcome'].includes(name)) hasContent = true;
  }
  if (given('durationMs')) {
    if (!Number.isSafeInteger(entry.durationMs) || entry.durationMs < 0) {
      throw new CliError('invalid duration; use whole milliseconds, 0 or more', 2);
    }
  }
  if (!hasContent) throw new CliError('trace entry needs a step, model or outcome', 2);
}

function parseTraceList(trace) {
  if (trace === undefined || trace === null || trace === '') return [];
  let parsed = trace;
  if (typeof trace === 'string') {
    try {
      parsed = parseJson(trace);
    } catch {
      throw new CliError('finish: --trace is not valid JSON', 2);
    }
  }
  if (!Array.isArray(parsed)) throw new CliError('finish: --trace must be a JSON array of trace entries', 2);
  for (const entry of parsed) validateTraceEntry(entry);
  return parsed;
}

/** Verifies `.claude` inside `cwd` is absent or a real directory within `cwd` (never a symlink/junction escape). */
function safeClaudeDir(cwd, { create = false } = {}) {
  const root = fs.realpathSync(cwd);
  const claude = path.join(root, '.claude');
  const existing = fs.lstatSync(claude, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new CliError(`${claude} is a symlink or not a directory; refusing to use it`);
    }
    if (fs.realpathSync(claude) !== claude) {
      throw new CliError(`${claude} resolves outside ${root}; refusing to use it`);
    }
  } else if (create) {
    fs.mkdirSync(claude, { recursive: true });
    if (fs.realpathSync(claude) !== claude) {
      throw new CliError(`${claude} resolves outside ${root}; refusing to use it`);
    }
  }
  return { root, claude, exists: Boolean(existing) || create };
}

/** Returns absolute path for a regular file directly inside `<cwd>/.claude`, throwing on symlink/dir escapes. */
function safeClaudeFile(cwd, name, { createDir = false } = {}) {
  const { claude, exists } = safeClaudeDir(cwd, { create: createDir });
  const target = path.join(claude, name);
  if (!exists) return { file: target, stat: null };
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CliError(`${target} is a symlink or not a regular file; refusing to use it`);
    }
    if (fs.realpathSync(target) !== target) {
      throw new CliError(`${target} resolves outside ${claude}; refusing to use it`);
    }
  }
  return { file: target, stat };
}

function normalizeLessons(rawLessons, now) {
  const date = new Date(now).toISOString().slice(0, 10);
  return (Array.isArray(rawLessons) ? rawLessons : [rawLessons])
    .filter((item) => item !== undefined && item !== null)
    .map((item) => cleanLine(item, 200).replace(/^-(?:\s+|$)/, '').trim())
    .filter(Boolean)
    .slice(0, MAX_LESSONS_PER_RUN)
    .map((text) => {
      const parsed = parseLessonEntry(text);
      const stamp = parsed.date ?? date;
      if (parsed.scoped) return `- ${stamp} [${parsed.scopes.join(', ')}] ${parsed.text}`;
      return /^\d{4}-\d{2}-\d{2}\s+/.test(text) ? `- ${text}` : `- ${date} ${text}`;
    });
}

function appendLessons(cwd, cleaned) {
  if (!cleaned.length) return [];

  const { file, stat } = safeClaudeFile(cwd, LESSONS_FILE, { createDir: true });
  const existingText = stat ? fs.readFileSync(file, 'utf8') : '';
  const headers = [];
  const bullets = [];
  for (const line of existingText.split(/\r?\n/)) {
    if (line.startsWith('- ')) bullets.push(line);
    else if (line.trim() && !bullets.length) headers.push(line);
  }
  const kept = [...bullets, ...cleaned].slice(-LESSONS_LIMIT);
  const content = `${[...headers, ...kept].join('\n')}\n`;
  const tmp = path.join(path.dirname(file), `.${LESSONS_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  try {
    // Re-check target immediately before rename to prevent symlink replacement or write-through.
    safeClaudeFile(cwd, LESSONS_FILE);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
  try {
    repairExclude(cwd, true, path.join('.claude', LESSONS_FILE), RUN_FILES_GLOB);
  } catch {
    // Outside git or odd repo: non-fatal, left for doctor --fix.
  }
  return cleaned;
}

function cleanupRunFiles(cwd) {
  const { exists } = safeClaudeDir(cwd);
  if (!exists) return [];
  const removed = [];
  for (const name of CLEANUP_FILES) {
    const { file, stat } = safeClaudeFile(cwd, name);
    if (!stat) continue;
    fs.unlinkSync(file);
    removed.push(path.join('.claude', name));
  }
  return removed;
}

/**
 * Atomic Step 7 bookkeeping:
 * 1. Validates and records `--trace` step entries plus one `step: "run"` entry (honoring telemetry.enabled).
 * 2. Appends up to 2 sanitized `--lesson` bullets (trimmed to newest 20, symlink-safe, git-excluded), skipped for AUDIT.
 * 3. Removes `.claude/auto-build-state.json` and `.claude/auto-build-plan.md` (regular files only) when status is DONE.
 */
export function finishRun({
  configDir,
  cwd = process.cwd(),
  status,
  level,
  shape,
  trace,
  lessons = [],
  now = Date.now(),
} = {}) {
  const { status: normalizedStatus, warning } = normalizeStatus(status);
  const warnings = warning ? [warning] : [];
  const stepEntries = parseTraceList(trace);
  const runEntry = {
    ts: new Date(now).toISOString(),
    step: 'run',
    ...(level ? { level } : {}),
    ...(shape ? { shape } : {}),
    outcome: normalizedStatus,
  };
  validateTraceEntry(runEntry);

  const pendingLessons = normalizedStatus === 'AUDIT' ? [] : normalizeLessons(lessons, now);
  // Pre-validate `.claude` safety before recording telemetry so a symlink escape writes nothing at all.
  if (pendingLessons.length) safeClaudeFile(cwd, LESSONS_FILE);
  if (normalizedStatus === 'DONE') {
    const { exists } = safeClaudeDir(cwd);
    if (exists) for (const name of CLEANUP_FILES) safeClaudeFile(cwd, name);
  }

  let telemetryEnabled = true;
  let tracesRecorded = 0;
  for (const entry of [...stepEntries, runEntry]) {
    const recorded = recordTrace(configDir, entry);
    if (recorded === null) telemetryEnabled = false;
    else tracesRecorded += 1;
  }

  const lessonsAdded = appendLessons(cwd, pendingLessons);
  const cleaned = normalizedStatus === 'DONE' ? cleanupRunFiles(cwd) : [];

  return {
    status: normalizedStatus,
    telemetryEnabled,
    tracesRecorded,
    lessonsAdded,
    cleaned,
    warnings,
  };
}

export function formatFinish(result) {
  const lines = [
    ...(result.warnings ?? []).map((w) => `warning: ${w}`),
    `finish ${result.status}: ${result.telemetryEnabled ? `${result.tracesRecorded} trace(s) recorded` : 'telemetry disabled'}, ${result.lessonsAdded.length} lesson(s) added, ${result.cleaned.length} file(s) cleaned`,
  ];
  return lines.join('\n');
}
