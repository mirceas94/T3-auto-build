// Ratchet-only per-repository policy (.claude/auto-build-policy.json). Node >=22, node:* only.
// Strictly declarative and tightening-only: never executes commands, never modifies allowlists/models,
// and never relaxes user flags, retired models, or guard hooks.
import fs from 'node:fs';
import path from 'node:path';
import { isObject } from '../hooks/_shared.mjs';

export const POLICY_FILE = 'auto-build-policy.json';
export const POLICY_REL = path.join('.claude', POLICY_FILE);
export const POLICY_LEVELS = Object.freeze(['L1', 'L2', 'L3']);
export const POLICY_KEYS = Object.freeze(['minLevel', 'maxParallelBuilders', 'strictPaths', 'requireDualAudit']);

const MAX_POLICY_BYTES = 64 * 1024;
const MAX_STRICT_PATHS = 100;
const MAX_GLOB_LENGTH = 260;
const DEFAULT_GLOBAL_MAX_BUILDERS = 2;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;
const LEVEL_RANK = Object.freeze({ L1: 1, L2: 2, L3: 3 });

const quote = (value) => String(JSON.stringify(value)).slice(0, 80);

function normalizeRelativeGlob(raw) {
  if (typeof raw !== 'string') return { ok: false, error: `strictPaths entry must be a string: ${quote(raw)}` };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_GLOB_LENGTH || CONTROL_RE.test(trimmed)) {
    return { ok: false, error: `invalid strictPaths glob: ${quote(raw)}` };
  }
  if (/^(?:[\\/]|[a-z]:)/i.test(trimmed)) {
    return { ok: false, error: `strictPaths glob must be relative: ${quote(raw)}` };
  }
  const slash = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!slash) return { ok: false, error: `empty strictPaths glob: ${quote(raw)}` };
  const segments = slash.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { ok: false, error: `strictPaths glob contains invalid segment: ${quote(raw)}` };
  }
  return { ok: true, value: slash };
}

/** Validates a parsed policy object. Rejects unknown keys and invalid values. */
export function validateRepoPolicy(raw) {
  if (!isObject(raw)) return { valid: false, policy: null, errors: ['policy must be a JSON object'] };
  const errors = [];
  for (const key of Object.keys(raw)) {
    if (RESERVED_KEYS.has(key) || !POLICY_KEYS.includes(key)) {
      errors.push(`unknown policy key ${quote(key)}`);
    }
  }

  let minLevel = null;
  if (Object.hasOwn(raw, 'minLevel')) {
    if (typeof raw.minLevel === 'string' && POLICY_LEVELS.includes(raw.minLevel)) {
      minLevel = raw.minLevel;
    } else {
      errors.push(`minLevel must be one of ${POLICY_LEVELS.join(', ')}`);
    }
  }

  let maxParallelBuilders = null;
  if (Object.hasOwn(raw, 'maxParallelBuilders')) {
    if (Number.isInteger(raw.maxParallelBuilders) && raw.maxParallelBuilders >= 1 && raw.maxParallelBuilders <= 6) {
      maxParallelBuilders = raw.maxParallelBuilders;
    } else {
      errors.push('maxParallelBuilders must be an integer between 1 and 6');
    }
  }

  let strictPaths = [];
  if (Object.hasOwn(raw, 'strictPaths')) {
    if (!Array.isArray(raw.strictPaths)) {
      errors.push('strictPaths must be an array of relative path globs');
    } else if (raw.strictPaths.length > MAX_STRICT_PATHS) {
      errors.push(`strictPaths cannot exceed ${MAX_STRICT_PATHS} entries`);
    } else {
      const normalized = [];
      for (const entry of raw.strictPaths) {
        const check = normalizeRelativeGlob(entry);
        if (!check.ok) errors.push(check.error);
        else if (!normalized.includes(check.value)) normalized.push(check.value);
      }
      strictPaths = normalized;
    }
  }

  let requireDualAudit = false;
  if (Object.hasOwn(raw, 'requireDualAudit')) {
    if (typeof raw.requireDualAudit === 'boolean') {
      requireDualAudit = raw.requireDualAudit;
    } else {
      errors.push('requireDualAudit must be a boolean');
    }
  }

  if (errors.length) return { valid: false, policy: null, errors };
  return {
    valid: true,
    policy: { minLevel, maxParallelBuilders, strictPaths, requireDualAudit },
    errors: [],
  };
}

/** Linear-time wildcard matcher for a single path segment (`*` and `?`, no regex backtracking). */
function matchSegment(text, pattern) {
  let ti = 0;
  let pi = 0;
  let star = -1;
  let match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      star = pi;
      match = ti;
      pi += 1;
    } else if (star >= 0) {
      pi = star + 1;
      match += 1;
      ti = match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/** Deterministic, ReDoS-free relative glob matcher supporting `*`, `?`, and `**` path segments. */
export function matchPolicyGlob(relPath, pattern) {
  if (typeof relPath !== 'string' || typeof pattern !== 'string') return false;
  const cleanPath = relPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  const cleanPattern = pattern.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleanPath || !cleanPattern) return false;
  const pSegs = cleanPath.split('/');
  const gSegs = cleanPattern.split('/');

  let prev = new Array(pSegs.length + 1).fill(false);
  prev[0] = true;
  for (let gi = 0; gi < gSegs.length; gi += 1) {
    const g = gSegs[gi];
    const next = new Array(pSegs.length + 1).fill(false);
    if (g === '**') {
      let seen = false;
      for (let pi = 0; pi <= pSegs.length; pi += 1) {
        seen = seen || prev[pi];
        next[pi] = seen;
      }
    } else {
      for (let pi = 0; pi < pSegs.length; pi += 1) {
        if (prev[pi] && matchSegment(pSegs[pi], g)) next[pi + 1] = true;
      }
    }
    prev = next;
  }
  return prev[pSegs.length];
}

/** Decodes a C-quoted `git status --porcelain` path token (handling `\"`, `\\`, `\t`, octal UTF-8 escapes). */
function unquoteGitPath(raw) {
  const text = String(raw ?? '').trim();
  if (!(text.length >= 2 && text[0] === '"' && text.at(-1) === '"')) return text;
  const inner = text.slice(1, -1);
  const bytes = [];
  const SIMPLE = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < inner.length;) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += 1 + oct.length;
      } else if (Object.hasOwn(SIMPLE, next)) {
        bytes.push(SIMPLE[next]);
        i += 2;
      } else {
        const cp = inner.codePointAt(i + 1);
        const ch = String.fromCodePoint(cp);
        bytes.push(...Buffer.from(ch, 'utf8'));
        i += 1 + ch.length;
      }
    } else {
      const cp = inner.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += ch.length;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Splits a porcelain rename/copy body (`from -> to`), honoring quoted paths that may contain ` -> `. */
function splitPorcelainRename(body) {
  let quote = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) i += 1;
      else if (ch === '"') quote = false;
    } else if (ch === '"') {
      quote = true;
    } else if (body.startsWith(' -> ', i)) {
      return [body.slice(0, i), body.slice(i + 4)];
    }
  }
  return null;
}

/** Extracts unquoted relative file paths from `git status --porcelain` lines (including rename source & target). */
export function baselinePaths(lines) {
  const paths = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== 'string' || line.length < 4) continue;
    const status = line.slice(0, 2);
    const body = line.slice(3);
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const pair = splitPorcelainRename(body);
      if (pair) {
        const from = unquoteGitPath(pair[0]);
        const to = unquoteGitPath(pair[1]);
        if (from) paths.push(from);
        if (to) paths.push(to);
        continue;
      }
    }
    const clean = unquoteGitPath(body);
    if (clean) paths.push(clean);
  }
  return [...new Set(paths)];
}

/** Returns unique paths from `paths` that match at least one glob in `strictPaths`. */
export function matchingStrictPaths(paths, strictPaths) {
  if (!Array.isArray(paths) || !Array.isArray(strictPaths) || !strictPaths.length) return [];
  const hits = [];
  for (const item of paths) {
    if (strictPaths.some((glob) => matchPolicyGlob(item, glob)) && !hits.includes(item)) {
      hits.push(item);
    }
  }
  return hits;
}

/**
 * Loads and validates `<cwd>/.claude/auto-build-policy.json` without traversing symlinks/junctions
 * outside `cwd`. Never throws.
 */
export function loadRepoPolicy(cwd = process.cwd()) {
  let root;
  try {
    root = fs.realpathSync(cwd);
  } catch (error) {
    return {
      present: false, valid: false, file: path.join(cwd, POLICY_REL), policy: null,
      errors: [`cannot resolve project directory (${error.code ?? error.name})`],
    };
  }
  const claude = path.join(root, '.claude');
  const file = path.join(claude, POLICY_FILE);

  let claudeStat;
  try {
    claudeStat = fs.lstatSync(claude, { throwIfNoEntry: false });
    if (!claudeStat) return { present: false, valid: true, file, policy: null, errors: [] };
    if (claudeStat.isSymbolicLink() || !claudeStat.isDirectory() || fs.realpathSync(claude) !== claude) {
      return {
        present: true, valid: false, file, policy: null,
        errors: ['.claude is a symlink or resolves outside project; refusing to read policy'],
      };
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return { present: false, valid: true, file, policy: null, errors: [] };
    return {
      present: true, valid: false, file, policy: null,
      errors: [`cannot inspect .claude (${error.code ?? error.name})`],
    };
  }

  let fileStat;
  try {
    fileStat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!fileStat) return { present: false, valid: true, file, policy: null, errors: [] };
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fs.realpathSync(file) !== file) {
      return {
        present: true, valid: false, file, policy: null,
        errors: [`${POLICY_REL} is a symlink or not a regular file`],
      };
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return { present: false, valid: true, file, policy: null, errors: [] };
    return {
      present: true, valid: false, file, policy: null,
      errors: [`cannot inspect ${POLICY_REL} (${error.code ?? error.name})`],
    };
  }
  if (fileStat.size > MAX_POLICY_BYTES) {
    return {
      present: true, valid: false, file, policy: null,
      errors: [`${POLICY_REL} exceeds ${MAX_POLICY_BYTES} bytes`],
    };
  }

  let parsed;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      present: true, valid: false, file, policy: null,
      errors: [`${POLICY_REL} is unreadable or invalid JSON (${error.code ?? error.name})`],
    };
  }

  const validated = validateRepoPolicy(parsed);
  return { present: true, valid: validated.valid, file, policy: validated.policy, errors: validated.errors };
}

/**
 * Computes tightening-only policy effects against global config, inline run flags, and git baseline.
 * Never relaxes any global limit or flag.
 */
export function applyRepoPolicy(policy, { globalMaxParallelBuilders = null, flags = [], baseline = [] } = {}) {
  const tokenList = Array.isArray(flags) ? flags : [];
  const matchedStrictPaths = matchingStrictPaths(baselinePaths(baseline), policy.strictPaths);
  const effectiveMinLevel = matchedStrictPaths.length
    ? 'L3'
    : policy.minLevel;
  // Tightening-only ratchet: v1 configs default to 2 (matching lib/render.mjs); 0 stays 0.
  const globalCap = Number.isInteger(globalMaxParallelBuilders) && globalMaxParallelBuilders >= 0
    ? globalMaxParallelBuilders
    : DEFAULT_GLOBAL_MAX_BUILDERS;
  const effectiveMaxParallelBuilders = policy.maxParallelBuilders !== null
    ? Math.min(globalCap, policy.maxParallelBuilders)
    : globalCap;

  const errors = [];
  const warnings = [];
  if (policy.requireDualAudit && tokenList.includes('--no-audit')) {
    errors.push(`--no-audit is blocked by repo policy (${POLICY_REL} sets requireDualAudit: true)`);
  }
  if (effectiveMinLevel && tokenList.includes('--fast')) {
    warnings.push(`repo policy (${POLICY_REL}) floors complexity at ${effectiveMinLevel} even under --fast`);
  }
  if (matchedStrictPaths.length) {
    const shown = matchedStrictPaths.slice(0, 5).join(', ');
    const more = matchedStrictPaths.length > 5 ? ` +${matchedStrictPaths.length - 5} more` : '';
    warnings.push(`repo policy strictPaths matched (${shown}${more}): complexity forced to L3`);
  }

  return {
    minLevel: policy.minLevel,
    effectiveMinLevel,
    maxParallelBuilders: policy.maxParallelBuilders,
    effectiveMaxParallelBuilders,
    strictPaths: [...policy.strictPaths],
    matchedStrictPaths,
    requireDualAudit: policy.requireDualAudit,
    errors,
    warnings,
  };
}

/** Floors a Triage complexity level upward to at least `minLevel`; never lowers a level. */
export function floorLevel(level, minLevel) {
  if (!minLevel || !Object.hasOwn(LEVEL_RANK, minLevel)) return level;
  if (!level || !Object.hasOwn(LEVEL_RANK, level)) return minLevel;
  return LEVEL_RANK[level] < LEVEL_RANK[minLevel] ? minLevel : level;
}

/** One-line summary of an active valid policy for preflight/doctor output. */
export function summarizePolicy(effective) {
  const parts = [];
  if (effective.effectiveMinLevel) {
    parts.push(`minLevel=${effective.effectiveMinLevel}${effective.matchedStrictPaths?.length ? ' (strictPaths matched)' : ''}`);
  }
  if (effective.maxParallelBuilders !== null && effective.maxParallelBuilders !== undefined) {
    const eff = effective.effectiveMaxParallelBuilders;
    parts.push(`maxParallelBuilders=${eff ?? effective.maxParallelBuilders}`);
  }
  if (effective.strictPaths?.length) parts.push(`strictPaths=${effective.strictPaths.length}`);
  if (effective.requireDualAudit) parts.push('requireDualAudit=true');
  return parts.length ? parts.join(', ') : 'empty (no tightening rules)';
}

const LESSON_PATH_HINT_RE = /^[^\s]+$/;
const HAS_PATH_OR_GLOB_CHAR_RE = /[\\/*?.]/;

function parseScopeTokenList(rawList, explicitAppliesTo) {
  const items = rawList.split(',').map((s) => s.trim()).filter(Boolean);
  if (!items.length || items.length > 20) return null;
  const normalized = [];
  for (const item of items) {
    if (!LESSON_PATH_HINT_RE.test(item)) return null;
    if (!explicitAppliesTo && !HAS_PATH_OR_GLOB_CHAR_RE.test(item)) return null;
    const check = normalizeRelativeGlob(item);
    if (!check.ok) return null;
    if (!normalized.includes(check.value)) normalized.push(check.value);
  }
  return normalized;
}

/**
 * Parses a lesson bullet line (with or without leading `- ` and optional `YYYY-MM-DD ` date).
 * Plain lines stay global (`scopes: []`); optional `[hooks/**, lib/policy.mjs] <text>` or
 * `[applies-to: hooks/**, lib/policy.mjs] <text>` prefixes scope the lesson to matching paths.
 */
export function parseLessonEntry(rawLine) {
  const raw = String(rawLine ?? '').replace(/^-(?:\s+|$)/, '').trim();
  let rest = raw;
  let date = null;
  const dateMatch = rest.match(/^(\d{4}-\d{2}-\d{2})\s+(.*)$/);
  if (dateMatch) {
    date = dateMatch[1];
    rest = dateMatch[2].trim();
  }
  let scopes = [];
  let text = rest;
  const bracketMatch = rest.match(/^\[([^\]]+)\]\s+(.+)$/);
  if (bracketMatch) {
    const inner = bracketMatch[1].trim();
    const explicit = /^applies-to\s*:/i.test(inner);
    const listText = explicit ? inner.replace(/^applies-to\s*:/i, '').trim() : inner;
    const parsed = parseScopeTokenList(listText, explicit);
    if (parsed && parsed.length) {
      scopes = parsed;
      text = bracketMatch[2].trim();
    }
  } else {
    const inlineMatch = rest.match(/^applies-to\s*:\s*([^—|;]+?)\s*(?:—|\||;)\s*(.+)$/i);
    if (inlineMatch) {
      const parsed = parseScopeTokenList(inlineMatch[1].trim(), true);
      if (parsed && parsed.length) {
        scopes = parsed;
        text = inlineMatch[2].trim();
      }
    }
  }
  return { raw, date, scopes, text, scoped: scopes.length > 0 };
}

/** True when a parsed lesson applies to `activePaths` (global lessons always match; scoped require at least one path hit). */
export function lessonMatchesPaths(entry, activePaths) {
  if (!entry?.scoped || !entry.scopes?.length) return true;
  if (!Array.isArray(activePaths) || !activePaths.length) return false;
  return activePaths.some((filePath) => entry.scopes.some((glob) => matchPolicyGlob(filePath, glob)));
}

const PLAN_PATH_TOKEN_RE = /`([^`\r\n]+)`|(?<![A-Za-z0-9_:/.-])([A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+)(?![A-Za-z0-9_.-])/g;

/** Extracts normalized relative file paths referenced in `.claude/auto-build-plan.md` (ignoring URLs, flags, and `..`). */
export function extractPlanPaths(planText) {
  if (typeof planText !== 'string' || !planText) return [];
  const found = [];
  const consider = (raw) => {
    const cleaned = String(raw ?? '').trim().replace(/^['"(]+|['"),.;:]+$/g, '');
    if (!cleaned || cleaned.includes('://') || cleaned.startsWith('-') || /\s/.test(cleaned)) return;
    if (!/[\\/.]/.test(cleaned)) return;
    const check = normalizeRelativeGlob(cleaned);
    if (!check.ok) return;
    // Ignore glob wildcards in plan prose unless they name a concrete path/file.
    if (/[*?]/.test(check.value)) return;
    if (!found.includes(check.value)) found.push(check.value);
  };
  for (const line of planText.split(/\r?\n/)) {
    for (const m of line.matchAll(PLAN_PATH_TOKEN_RE)) {
      const candidate = m[1] ?? m[2];
      if (!candidate) continue;
      if (m[1]) {
        for (const piece of candidate.split(/[,\s]+/)) consider(piece);
      } else {
        consider(candidate);
      }
    }
  }
  return found;
}
