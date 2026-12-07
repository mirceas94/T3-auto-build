// Deterministic Step 2 (`check-plan`) and Step 3.5 (`check-diff`) guards. Node >=22, node:* only.
import fs from 'node:fs';
import path from 'node:path';
import { isObject, parseJson, run, which } from '../hooks/_shared.mjs';
import { CliError } from './paths.mjs';

const PLAN_REL = path.join('.claude', 'auto-build-plan.md');
const LEVEL_CAPS = { L2: 40, L3: 60 };
const REQUIRED_HEADINGS = ['Waves', 'Contracts', 'Edge cases', 'Tests'];

/** Normalizes a relative repository path to forward slashes without leading `./`. */
export function normalizeRepoPath(raw) {
  let text = String(raw ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith('`') && text.endsWith('`'))) {
    text = text.slice(1, -1).trim();
  }
  text = text.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
  return text;
}

/** Verifies `.claude/auto-build-plan.md` does not traverse a symlink escaping `cwd`. */
function safePlanPath(cwd) {
  const root = fs.realpathSync(cwd);
  const claude = path.join(root, '.claude');
  const claudeStat = fs.lstatSync(claude, { throwIfNoEntry: false });
  if (!claudeStat) return { exists: false, file: path.join(root, PLAN_REL) };
  if (claudeStat.isSymbolicLink() || !claudeStat.isDirectory() || fs.realpathSync(claude) !== claude) {
    throw new CliError(`${claude} is a symlink or resolves outside ${root}; refusing to read it`);
  }
  const file = path.join(claude, 'auto-build-plan.md');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { exists: false, file };
  if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== file) {
    throw new CliError(`${file} is a symlink or not a regular file; refusing to read it`);
  }
  return { exists: true, file };
}

function splitFileTokens(segment) {
  // Take text before ` - ` or ` — ` goal separator when present.
  const filesPart = segment.split(/\s+[—–-]\s+/)[0].trim();
  if (!filesPart) return [];
  return filesPart
    .split(',')
    .map((part) => normalizeRepoPath(part))
    .filter((token) => token && !/^\(?none\)?$/i.test(token));
}

function parseWaveGroups(lines) {
  let inWaves = false;
  let currentEntry = null;
  const waveEntries = [];

  for (const rawLine of lines) {
    if (/^#{1,2}\s/.test(rawLine)) {
      inWaves = /^##\s+Waves\s*$/i.test(rawLine.trim());
      currentEntry = null;
      continue;
    }
    if (!inWaves) continue;
    const topMatch = rawLine.match(/^\s*-\s*Wave\s+(\d+)([a-zA-Z0-9._-]*)?(?:\s*\(([^)]+)\))?\s*:\s*(.*)$/i);
    if (topMatch) {
      const waveNum = topMatch[1];
      const suffix = topMatch[2] ?? '';
      const paren = topMatch[3] ?? '';
      const rest = topMatch[4].trim();
      const label = `Wave ${waveNum}${suffix}${paren ? ` (${paren})` : ''}`;
      const topGroups = [];
      if (rest) {
        const beforeGoal = rest.split(/\s+[—–-]\s+/)[0];
        if (beforeGoal.includes('|')) {
          beforeGoal.split('|').forEach((part, idx) => {
            const files = splitFileTokens(part);
            if (files.length) topGroups.push({ label: `${label} group ${idx + 1}`, files });
          });
        } else {
          const files = splitFileTokens(rest);
          if (files.length) topGroups.push({ label, files });
        }
      }
      currentEntry = { wave: waveNum, label, text: rest, topGroups, subGroups: [] };
      waveEntries.push(currentEntry);
      continue;
    }
    // Indented parallel builder sub-bullet under the current wave.
    const subMatch = currentEntry && rawLine.match(/^\s{2,}[-*]\s+(?:[^:]{1,30}:\s*)?(.+)$/);
    if (subMatch) {
      const files = splitFileTokens(subMatch[1]);
      if (files.length) {
        currentEntry.subGroups.push({ label: `${currentEntry.label} (${subMatch[1].trim().slice(0, 40)})`, files });
      }
    }
  }

  // Build parallel groups per wave number: when an entry has indented sub-bullets, those define its parallel groups
  // (preventing parent-vs-child self-overlap); otherwise use the entry's top-level groups.
  const groupsByWave = new Map();
  for (const entry of waveEntries) {
    const groups = entry.subGroups.length ? entry.subGroups : entry.topGroups;
    if (!groups.length) continue;
    const list = groupsByWave.get(entry.wave) ?? [];
    list.push(...groups);
    groupsByWave.set(entry.wave, list);
  }
  return { waveEntries, groupsByWave };
}

/**
 * Validates `.claude/auto-build-plan.md` line cap, required headings, non-empty waves, and parallel file disjointness.
 */
export function checkPlan({ cwd = process.cwd(), level = 'L2' } = {}) {
  const normalizedLevel = String(level ?? 'L2').trim().toUpperCase();
  if (!Object.hasOwn(LEVEL_CAPS, normalizedLevel)) {
    throw new CliError(`invalid --level "${level}"; use L2 or L3`, 2);
  }
  const maxLines = LEVEL_CAPS[normalizedLevel];
  const { exists, file } = safePlanPath(cwd);
  if (!exists) {
    return {
      ok: false,
      file,
      level: normalizedLevel,
      lineCount: 0,
      maxLines,
      waves: 0,
      findings: [`plan file not found: ${PLAN_REL}`],
    };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const lineCount = raw.trim() === '' ? 0 : lines.length;
  const findings = [];

  if (lineCount === 0) findings.push('plan file is empty');
  if (lineCount > maxLines) {
    findings.push(`plan has ${lineCount} lines, exceeding ${normalizedLevel} cap of ${maxLines} lines`);
  }

  const headings = new Set(
    lines
      .map((line) => line.match(/^##\s+(.+?)\s*$/)?.[1]?.toLowerCase())
      .filter(Boolean),
  );
  for (const required of REQUIRED_HEADINGS) {
    if (!headings.has(required.toLowerCase())) {
      findings.push(`missing required heading: ## ${required}`);
    }
  }

  const { waveEntries, groupsByWave } = parseWaveGroups(lines);
  if (waveEntries.length === 0) {
    findings.push('## Waves section must contain at least one "- Wave <n>: <files> - <goal>" entry');
  } else {
    for (const entry of waveEntries) {
      const hasFiles = entry.topGroups.length > 0 || entry.subGroups.length > 0;
      if (!hasFiles) findings.push(`${entry.label} has no files`);
    }
  }

  for (const [waveNum, groups] of groupsByWave.entries()) {
    if (groups.length < 2) continue;
    const owners = new Map();
    for (const group of groups) {
      for (const filePath of new Set(group.files)) {
        const key = filePath.toLowerCase();
        if (owners.has(key)) {
          findings.push(`Wave ${waveNum} parallel file overlap: "${filePath}" owned by both ${owners.get(key)} and ${group.label}`);
        } else {
          owners.set(key, group.label);
        }
      }
    }
  }

  return {
    ok: findings.length === 0,
    file,
    level: normalizedLevel,
    lineCount,
    maxLines,
    waves: waveEntries.length,
    findings,
  };
}

export function formatCheckPlan(result) {
  if (result.ok) {
    return `check-plan OK (${result.level}: ${result.lineCount}/${result.maxLines} lines, ${result.waves} wave(s))`;
  }
  return [
    `check-plan FAILED (${result.level}: ${result.lineCount}/${result.maxLines} lines, ${result.waves} wave(s)):`,
    ...result.findings.map((finding) => `  - ${finding}`),
  ].join('\n');
}

const PORCELAIN_XY = /^[ MARCUDT?!]{2}$/;

/** Parses one `git status --porcelain -uall` line into `{ status, paths }` (both source & target on rename/copy). */
export function parsePorcelainLine(line) {
  if (typeof line !== 'string' || line.length < 4 || line[2] !== ' ') return null;
  const status = line.slice(0, 2);
  if (!PORCELAIN_XY.test(status) || status === '  ') return null;
  const rest = line.slice(3);
  if (!rest) return null;
  const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
  if (isRenameOrCopy && rest.includes(' -> ')) {
    const [from, to] = rest.split(' -> ');
    return { status, paths: [normalizeRepoPath(from), normalizeRepoPath(to)].filter(Boolean) };
  }
  return { status, paths: [normalizeRepoPath(rest)].filter(Boolean) };
}

/** Runs `git -C <cwd> --no-pager -c core.quotepath=false -c core.fsmonitor=false status --porcelain -uall`. */
export function gitStatusPorcelain(cwd) {
  const git = which('git');
  if (!git) throw new CliError('git is not available on PATH');
  const result = run(git, ['-C', cwd, '--no-pager', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.pager=cat', 'status', '--porcelain', '-uall'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 15_000,
  });
  if (!result || result.status !== 0) {
    throw new CliError(`git status failed in ${cwd} (not a git repository or git error)`);
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function parseOwnedList(owned) {
  const items = Array.isArray(owned) ? owned : owned === undefined ? [] : [owned];
  const parsed = items
    .flatMap((value) => String(value).split(','))
    .map((part) => normalizeRepoPath(part))
    .filter(Boolean);
  if (!parsed.length) throw new CliError('check-diff requires --owned <paths>', 2);
  return [...new Set(parsed)];
}

function parseBaselineInput(baseline) {
  if (baseline === undefined || baseline === null || baseline === '') return [];
  if (Array.isArray(baseline)) return baseline.filter((line) => typeof line === 'string' && line.length > 0);
  if (typeof baseline !== 'string') throw new CliError('check-diff: --baseline must be a file path or JSON string', 2);

  const trimmed = baseline.trim();
  if (!trimmed) return [];
  const looksJson = trimmed.startsWith('[') || trimmed.startsWith('{');
  let rawText = baseline;
  if (!looksJson) {
    const stat = fs.statSync(trimmed, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      // Preserve leading spaces on line 1 (e.g. " M base.txt" porcelain status codes).
      rawText = fs.readFileSync(trimmed, 'utf8').replace(/^\uFEFF/, '');
    } else if (!trimmed.includes('\n') && !parsePorcelainLine(baseline)) {
      throw new CliError(`check-diff: --baseline file not found: ${trimmed}`, 2);
    }
  }
  const trimmedRaw = rawText.trim();
  if (!trimmedRaw) return [];
  if (trimmedRaw.startsWith('[') || trimmedRaw.startsWith('{')) {
    let parsed;
    try {
      parsed = parseJson(trimmedRaw);
    } catch {
      throw new CliError('check-diff: --baseline is not valid JSON', 2);
    }
    if (Array.isArray(parsed)) return parsed.filter((line) => typeof line === 'string' && line.length > 0);
    if (isObject(parsed) && Array.isArray(parsed.baseline)) {
      return parsed.baseline.filter((line) => typeof line === 'string' && line.length > 0);
    }
    throw new CliError('check-diff: --baseline JSON must be an array of status lines or a preflight object', 2);
  }
  return rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function pathMatchesOwned(filePath, owned) {
  return owned.some((pattern) => {
    if (pattern.endsWith('/')) return filePath.startsWith(pattern);
    return filePath === pattern;
  });
}

/**
 * Compares current `git status --porcelain -uall` paths against baseline and `--owned` paths,
 * flagging unauthorized file changes (including both rename source and target paths).
 */
export function checkDiff({ cwd = process.cwd(), owned, baseline, statusLines } = {}) {
  const ownedPaths = parseOwnedList(owned);
  const baselineLines = parseBaselineInput(baseline);
  const baselinePaths = new Set();
  for (const line of baselineLines) {
    const parsed = parsePorcelainLine(line);
    if (parsed) {
      for (const p of parsed.paths) baselinePaths.add(p);
    } else {
      const normalized = normalizeRepoPath(line);
      if (normalized) baselinePaths.add(normalized);
    }
  }

  const currentLines = Array.isArray(statusLines) ? statusLines : gitStatusPorcelain(cwd);
  const changed = [];
  const unauthorized = [];
  const seenUnauthorized = new Set();

  for (const line of currentLines) {
    const parsed = parsePorcelainLine(line);
    if (!parsed) continue;
    changed.push({ status: parsed.status, paths: parsed.paths });
    for (const filePath of parsed.paths) {
      if (pathMatchesOwned(filePath, ownedPaths) || baselinePaths.has(filePath)) continue;
      if (!seenUnauthorized.has(filePath)) {
        seenUnauthorized.add(filePath);
        unauthorized.push({ path: filePath, status: parsed.status.trim() || parsed.status });
      }
    }
  }

  return {
    ok: unauthorized.length === 0,
    cwd,
    owned: ownedPaths,
    baselineCount: baselinePaths.size,
    changed,
    unauthorized,
  };
}

export function formatCheckDiff(result) {
  if (result.ok) {
    return `check-diff OK (${result.changed.length} changed, 0 unauthorized)`;
  }
  return [
    `check-diff FAILED (${result.unauthorized.length} unauthorized path(s)):`,
    ...result.unauthorized.map((item) => `  - [${item.status}] ${item.path}`),
  ].join('\n');
}
