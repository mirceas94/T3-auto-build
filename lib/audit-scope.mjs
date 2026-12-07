// Deterministic project-aware audit scope: 12 lenses, auditor groups, hotspot coverage partitions, conventions.
import fs from 'node:fs';
import path from 'node:path';
import { isObject, parseJson, run, which } from '../hooks/_shared.mjs';
import { CliError } from './paths.mjs';

export const ALWAYS_ON_LENSES = Object.freeze(['correctness', 'security', 'tests', 'maintainability']);
export const DETECTED_LENSES = Object.freeze(['ui', 'cli', 'api', 'performance', 'deps', 'data', 'docs', 'ops']);
export const ALL_LENSES = Object.freeze([...ALWAYS_ON_LENSES, ...DETECTED_LENSES]);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', '.venv', 'target', 'coverage']);
const MAX_WALK_DEPTH = 6;
const MAX_ENTRIES = 20_000;
const MAX_READ_BYTES = 512 * 1024;
const GIT_SAFE_FLAGS = ['--no-pager', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.pager=cat'];

const DEFAULT_GROUPS = [
  { id: 'G1', lenses: ['correctness', 'data'] },
  { id: 'G2', lenses: ['security', 'deps', 'ops'] },
  { id: 'G3', lenses: ['maintainability', 'api'] },
  { id: 'G4', lenses: ['tests', 'docs'] },
  { id: 'G5', lenses: ['ui', 'cli'] },
  { id: 'G6', lenses: ['performance'] },
];

const BUDGET_GROUPS = [
  { id: 'G1', lenses: ['correctness', 'data', 'performance'] },
  { id: 'G2', lenses: ['security', 'deps', 'ops'] },
  { id: 'G3', lenses: ['maintainability', 'api', 'tests', 'docs', 'ui', 'cli'] },
];

const UI_DEPS = new Set([
  'react', 'react-dom', 'vue', 'svelte', '@angular/core', 'solid-js', 'preact', 'next', 'nuxt', 'astro',
  'react-native', 'expo', '@remix-run/react', '@sveltejs/kit',
]);
const API_DEPS = new Set([
  'express', 'fastify', 'koa', 'hono', '@nestjs/core', 'elysia', 'trpc', '@trpc/server', 'graphql',
  'fastapi', 'flask', 'django', 'starlette', 'actix-web', 'axum', 'rocket', 'warp', 'gin', 'echo', 'fiber',
]);
const DATA_DEPS = new Set([
  'prisma', '@prisma/client', 'drizzle-orm', 'typeorm', 'sequelize', 'knex', 'mongoose', 'pg', 'mysql2',
  'better-sqlite3', 'sqlite3', 'sqlalchemy', 'alembic', 'sqlmodel', 'diesel', 'sqlx', 'sea-orm', 'gorm',
]);

const UI_EXT = /\.(?:html|htm|vue|svelte|tsx|jsx)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.[a-z0-9]+$/i;
const DOC_FILE = /(?:^|\/)(?:README[^/]*|docs\/.+)$/i;
const DATA_FILE = /\.sql$|(?:^|\/)(?:migrations|prisma|alembic)\//i;
const OPS_FILE = /(?:^|\/)(?:\.github\/workflows\/.+|Dockerfile(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|Makefile|\.env\.example)$/i;
const MANIFEST_FILE = /(?:^|\/)(?:package\.json|pyproject\.toml|requirements(?:-[^/]+)?\.txt|Cargo\.toml|go\.mod|pubspec\.yaml|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$/i;
const CONVENTION_FILE = /^(?:\.claude\/repo-profile\.md|\.eslintrc(?:\.[^/]+)?|eslint\.config\.[^/]+|biome\.jsonc?|\.prettierrc(?:\.[^/]+)?|prettier\.config\.[^/]+|\.?ruff\.toml|\.editorconfig|tsconfig(?:\.[^/]+)?\.json|jsconfig\.json|\.?rustfmt\.toml|\.stylelintrc(?:\.[^/]+)?)$/i;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|ico|svg|pdf|zip|tar|gz|tgz|7z|woff2?|ttf|eot|mp3|mp4|mov|webm|exe|dll|so|dylib|bin|wasm|lock|pyc|class|jar|o|a)$/i;

const toPosix = (p) => p.replace(/\\/g, '/');

function isInside(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Validates `--path <rel>` stays strictly inside `cwd` without absolute, `..`, or symlink escapes. */
function resolveScopeDir(cwd, relPath) {
  const rootReal = fs.realpathSync(cwd);
  if (!relPath || relPath === '.') return { rootReal, scopeDir: rootReal, scopeLabel: '.' };
  const raw = String(relPath).trim();
  if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new CliError(`--path must be relative to cwd: ${raw}`, 1);
  }
  const normalized = path.posix.normalize(toPosix(raw));
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new CliError(`--path escapes cwd: ${raw}`, 1);
  }
  const candidate = path.resolve(rootReal, normalized);
  if (!isInside(rootReal, candidate)) throw new CliError(`--path escapes cwd: ${raw}`, 1);
  // Check every path segment for symlinks before trusting realpath.
  let current = rootReal;
  for (const segment of normalized.split('/').filter((s) => s && s !== '.')) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new CliError(`--path does not exist: ${raw}`, 1);
    if (stat.isSymbolicLink()) {
      const targetReal = fs.realpathSync(current);
      if (!isInside(rootReal, targetReal)) throw new CliError(`--path symlink escapes cwd: ${raw}`, 1);
    }
  }
  const scopeReal = fs.realpathSync(candidate);
  if (!isInside(rootReal, scopeReal)) throw new CliError(`--path resolves outside cwd: ${raw}`, 1);
  const stat = fs.statSync(scopeReal);
  if (!stat.isDirectory()) throw new CliError(`--path is not a directory: ${raw}`, 1);
  return { rootReal, scopeDir: scopeReal, scopeLabel: toPosix(path.relative(rootReal, scopeReal)) || '.' };
}

function hasSkippedSegment(relPosix) {
  return relPosix.split('/').some((seg) => SKIP_DIRS.has(seg));
}

/** Safely lists regular files inside `scopeDir` (no symlinks escaping `rootReal`). Prefers git ls-files when in a git repo. */
function listFiles(rootReal, scopeDir, scopeLabel) {
  const git = which('git');
  let gitFiles = null;
  let inGitRepo = false;
  if (git) {
    const inside = run(git, ['-C', rootReal, ...GIT_SAFE_FLAGS, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
    });
    inGitRepo = inside?.status === 0 && inside.stdout.trim() === 'true';
    if (inGitRepo) {
      // If `scopeDir` itself is ignored by an ancestor repo's .gitignore, treat it as non-git and walk locally.
      const ignoredScope = run(git, ['-C', rootReal, ...GIT_SAFE_FLAGS, 'check-ignore', '-q', '--', scopeDir], {
        encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'], timeout: 10_000,
      });
      if (ignoredScope?.status === 0) {
        inGitRepo = false;
      } else {
        const lsArgs = ['-C', rootReal, ...GIT_SAFE_FLAGS, 'ls-files', '-co', '--exclude-standard'];
        if (scopeLabel !== '.') lsArgs.push('--', scopeLabel);
        const listed = run(git, lsArgs, {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024, timeout: 15_000,
        });
        if (listed?.status === 0) {
          gitFiles = listed.stdout.split(/\r?\n/).filter(Boolean);
        }
      }
    }
  }

  const verified = [];
  const checkAndAdd = (relPosix) => {
    if (verified.length >= MAX_ENTRIES) return;
    const clean = toPosix(relPosix).replace(/^\.\//, '');
    if (!clean || hasSkippedSegment(clean)) return;
    const abs = path.resolve(rootReal, clean);
    if (!isInside(scopeDir, abs)) return;
    let lstat;
    try {
      lstat = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) return;
    try {
      const realAbs = fs.realpathSync(abs);
      if (!isInside(scopeDir, realAbs)) return;
    } catch {
      return;
    }
    verified.push({ rel: clean, abs, bytes: lstat.size });
  };

  if (gitFiles !== null) {
    for (const rel of gitFiles) {
      if (verified.length >= MAX_ENTRIES) break;
      checkAndAdd(rel);
    }
    return { files: verified, inGitRepo };
  }

  // Fallback bounded directory walk (max depth 6, max 20,000 entries, never following symlinks).
  const walk = (dir, depth) => {
    if (depth > MAX_WALK_DEPTH || verified.length >= MAX_ENTRIES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (verified.length >= MAX_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(rootReal, full));
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        try {
          if (!isInside(rootReal, fs.realpathSync(full))) continue;
        } catch {
          continue;
        }
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        checkAndAdd(rel);
      }
    }
  };
  walk(scopeDir, 0);
  return { files: verified, inGitRepo };
}

function readTextSafe(abs, maxBytes = MAX_READ_BYTES) {
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function countLines(abs, bytes) {
  if (bytes === 0) return 0;
  if (bytes > MAX_READ_BYTES) return Math.ceil(bytes / 45);
  const text = readTextSafe(abs, MAX_READ_BYTES);
  if (text === null) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return text.endsWith('\n') ? lines - 1 : lines;
}

/** Reads 90-day git commit churn counts safely without shell or hooks; returns Map<relPosix, count> + skipped flag. */
function gitChurn90d(rootReal, scopeLabel, inGitRepo) {
  const counts = new Map();
  if (!inGitRepo) return { counts, skipped: true };
  const git = which('git');
  if (!git) return { counts, skipped: true };
  const args = ['-C', rootReal, ...GIT_SAFE_FLAGS, 'log', '--relative', '--no-show-signature', '--since=90.days', '--name-only', '--pretty=format:'];
  if (scopeLabel !== '.') args.push('--', scopeLabel);
  const res = run(git, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024, timeout: 15_000,
  });
  if (!res || res.status !== 0) return { counts, skipped: true };
  for (const line of res.stdout.split(/\r?\n/)) {
    const rel = toPosix(line.trim());
    if (rel) counts.set(rel, (counts.get(rel) ?? 0) + 1);
  }
  return { counts, skipped: false };
}

function inspectManifests(files, rootReal) {
  const deps = new Set();
  const entryPoints = new Set();
  const signals = {
    manifests: [],
    hasPkgBin: false,
    hasPkgApi: false,
    hasPyScripts: false,
    hasCargoBin: false,
    hasCargoLib: false,
    hasGoMain: false,
    hasPubspec: false,
    hasMobileDir: false,
  };

  for (const f of files) {
    const base = path.posix.basename(f.rel);
    if (MANIFEST_FILE.test(f.rel)) signals.manifests.push(f.rel);
    if (/^(?:android|ios)\//i.test(f.rel)) signals.hasMobileDir = true;
    if (base === 'pubspec.yaml') signals.hasPubspec = true;
    if (f.rel === 'src/main.rs' || f.rel.endsWith('/src/main.rs')) {
      signals.hasCargoBin = true;
      entryPoints.add(f.rel);
    }
    if (f.rel === 'src/lib.rs' || f.rel.endsWith('/src/lib.rs')) {
      signals.hasCargoLib = true;
      entryPoints.add(f.rel);
    }
    if (base === 'package.json') {
      const text = readTextSafe(f.abs);
      if (!text) continue;
      let pkg;
      try { pkg = parseJson(text); } catch { continue; }
      if (!isObject(pkg)) continue;
      const dir = path.posix.dirname(f.rel);
      const joinRel = (p) => toPosix(path.posix.normalize(dir === '.' ? p : `${dir}/${p}`)).replace(/^\.\//, '');
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        if (isObject(pkg[field])) for (const name of Object.keys(pkg[field])) deps.add(name);
      }
      if (pkg.bin) {
        signals.hasPkgBin = true;
        if (typeof pkg.bin === 'string') entryPoints.add(joinRel(pkg.bin));
        else if (isObject(pkg.bin)) {
          for (const val of Object.values(pkg.bin)) if (typeof val === 'string') entryPoints.add(joinRel(val));
        }
      }
      if (pkg.main || pkg.exports || pkg.module) {
        signals.hasPkgApi = true;
        if (typeof pkg.main === 'string') entryPoints.add(joinRel(pkg.main));
        if (typeof pkg.module === 'string') entryPoints.add(joinRel(pkg.module));
        if (typeof pkg.exports === 'string') entryPoints.add(joinRel(pkg.exports));
        else if (isObject(pkg.exports)) {
          for (const val of Object.values(pkg.exports)) {
            if (typeof val === 'string') entryPoints.add(joinRel(val));
            else if (isObject(val) && typeof val.import === 'string') entryPoints.add(joinRel(val.import));
          }
        }
      }
    } else if (base === 'pyproject.toml') {
      const text = readTextSafe(f.abs);
      if (!text) continue;
      if (/^\[(?:project\.scripts|tool\.poetry\.scripts)\]/m.test(text)) signals.hasPyScripts = true;
      for (const dep of [...UI_DEPS, ...API_DEPS, ...DATA_DEPS]) {
        if (new RegExp(`["'\\b]${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["'\\b>=<~]`, 'i').test(text)) deps.add(dep);
      }
    } else if (base === 'Cargo.toml') {
      const text = readTextSafe(f.abs);
      if (!text) continue;
      if (/^\[\[bin\]\]/m.test(text)) signals.hasCargoBin = true;
      for (const dep of [...API_DEPS, ...DATA_DEPS]) {
        if (new RegExp(`^\\s*${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`, 'm').test(text)) deps.add(dep);
      }
    } else if (base === 'go.mod') {
      const text = readTextSafe(f.abs);
      if (!text) continue;
      for (const dep of [...API_DEPS, ...DATA_DEPS]) {
        if (text.toLowerCase().includes(dep)) deps.add(dep);
      }
    } else if (base.endsWith('.go')) {
      const text = readTextSafe(f.abs, 4096);
      if (text && /^\s*package\s+main\b/m.test(text)) {
        signals.hasGoMain = true;
        entryPoints.add(f.rel);
      }
    }
  }

  // Also check top-level conventions even if scope is a subdir, plus inside scope.
  const conventions = [];
  const seenConv = new Set();
  for (const f of files) {
    if (CONVENTION_FILE.test(f.rel) || CONVENTION_FILE.test(path.posix.basename(f.rel))) {
      if (!seenConv.has(f.rel)) {
        seenConv.add(f.rel);
        conventions.push(f.rel);
      }
    }
  }
  const rootProfile = path.join(rootReal, '.claude', 'repo-profile.md');
  if (!seenConv.has('.claude/repo-profile.md')) {
    const stat = fs.lstatSync(rootProfile, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile() && isInside(rootReal, fs.realpathSync(rootProfile))) {
      conventions.push('.claude/repo-profile.md');
    }
  }

  return { deps, entryPoints, signals, conventions };
}

function detectLenses(files, { deps, signals }) {
  const active = new Map([
    ['correctness', 'always on (logic, error handling, concurrency, edge cases)'],
    ['security', 'always on (secrets, unsafe defaults, injection, boundaries)'],
    ['tests', 'always on (coverage gaps, weak assertions, flaky patterns)'],
    ['maintainability', 'always on (dead code, duplication, complexity, naming)'],
  ]);
  const skipped = new Map();
  const projectTypes = new Set();

  const hasUiDep = [...UI_DEPS].find((d) => deps.has(d));
  const hasUiFile = files.some((f) => UI_EXT.test(f.rel));
  if (hasUiDep || hasUiFile || signals.hasMobileDir || signals.hasPubspec) {
    const reasons = [];
    if (hasUiDep) reasons.push(`dep ${hasUiDep}`);
    if (hasUiFile) reasons.push('UI source files');
    if (signals.hasMobileDir || signals.hasPubspec) reasons.push('mobile project markers');
    active.set('ui', `detected (${reasons.join(', ')})`);
    if (signals.hasMobileDir || signals.hasPubspec || deps.has('react-native') || deps.has('expo')) {
      projectTypes.add('mobile');
    } else {
      projectTypes.add('frontend');
    }
  } else {
    skipped.set('ui', 'no frontend/mobile deps or UI files detected');
  }

  if (signals.hasPkgBin || signals.hasPyScripts || signals.hasCargoBin || signals.hasGoMain) {
    const reasons = [];
    if (signals.hasPkgBin) reasons.push('package.json bin');
    if (signals.hasPyScripts) reasons.push('pyproject scripts');
    if (signals.hasCargoBin) reasons.push('Cargo binary');
    if (signals.hasGoMain) reasons.push('Go package main');
    active.set('cli', `detected (${reasons.join(', ')})`);
    projectTypes.add('cli');
  } else {
    skipped.set('cli', 'no CLI binary entrypoints detected');
  }

  const hasApiDep = [...API_DEPS].find((d) => deps.has(d));
  if (signals.hasPkgApi || signals.hasCargoLib || hasApiDep) {
    const reasons = [];
    if (signals.hasPkgApi) reasons.push('package.json main/exports');
    if (signals.hasCargoLib) reasons.push('src/lib.rs');
    if (hasApiDep) reasons.push(`framework ${hasApiDep}`);
    active.set('api', `detected (${reasons.join(', ')})`);
    projectTypes.add(hasApiDep ? 'service' : 'library');
  } else {
    skipped.set('api', 'no library exports or HTTP/API framework detected');
  }

  const hasDataDep = [...DATA_DEPS].find((d) => deps.has(d));
  const hasDataFile = files.some((f) => DATA_FILE.test(f.rel));
  if (hasDataDep || hasDataFile) {
    const reasons = [];
    if (hasDataDep) reasons.push(`dep ${hasDataDep}`);
    if (hasDataFile) reasons.push('SQL/migration/schema files');
    active.set('data', `detected (${reasons.join(', ')})`);
    projectTypes.add('data');
  } else {
    skipped.set('data', 'no ORM deps, SQL, or migration files detected');
  }

  if (active.has('ui') || hasApiDep || active.has('data') || files.length >= 25) {
    const reasons = [];
    if (active.has('ui')) reasons.push('frontend/UI');
    if (hasApiDep) reasons.push('service/API');
    if (active.has('data')) reasons.push('data layer');
    if (!reasons.length) reasons.push(`${files.length} files in scope`);
    active.set('performance', `detected (${reasons.join(', ')})`);
  } else {
    skipped.set('performance', 'small non-UI/non-service codebase');
  }

  if (signals.manifests.length > 0) {
    active.set('deps', `detected (${signals.manifests.length} manifest(s); offline only)`);
    if (signals.manifests.filter((m) => path.posix.basename(m) === 'package.json').length > 1) {
      projectTypes.add('monorepo');
    }
  } else {
    skipped.set('deps', 'no package manifest found');
  }

  if (files.some((f) => DOC_FILE.test(f.rel))) {
    active.set('docs', 'detected (README/docs files)');
  } else {
    skipped.set('docs', 'no README or docs/ directory found');
  }

  if (files.some((f) => OPS_FILE.test(f.rel))) {
    active.set('ops', 'detected (CI/Docker/Makefile/env config)');
  } else {
    skipped.set('ops', 'no CI workflows, Docker, Makefile, or .env.example found');
  }

  if (projectTypes.size === 0) projectTypes.add('generic');
  return { active, skipped, projectTypes: [...projectTypes] };
}

function parseExplicitLenses(lensesArg) {
  const raw = Array.isArray(lensesArg) ? lensesArg : String(lensesArg).split(',');
  const chosen = [...new Set(raw.map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (!chosen.length) throw new CliError('--lenses must name at least one lens', 1);
  const unknown = chosen.filter((id) => !ALL_LENSES.includes(id));
  if (unknown.length) {
    throw new CliError(`unknown lens id(s): ${unknown.join(', ')}; valid: ${ALL_LENSES.join(', ')}`, 1);
  }
  return chosen;
}

function hasMatchingTest(relPosix, allRelSet) {
  if (TEST_FILE.test(relPosix)) return true;
  const parsed = path.posix.parse(relPosix);
  const stem = parsed.name.toLowerCase();
  for (const other of allRelSet) {
    if (!TEST_FILE.test(other)) continue;
    if (path.posix.basename(other).toLowerCase().includes(stem)) return true;
  }
  return false;
}

function fileAffinityForLenses(relPosix, groupLenses) {
  let bonus = 0;
  if (groupLenses.includes('tests') && TEST_FILE.test(relPosix)) bonus += 30;
  if (groupLenses.includes('docs') && DOC_FILE.test(relPosix)) bonus += 25;
  if (groupLenses.includes('ui') && (UI_EXT.test(relPosix) || /^(?:android|ios|src\/components|pages|app)\//i.test(relPosix))) bonus += 30;
  if (groupLenses.includes('cli') && /(?:^|\/)(?:bin|cli|cmd)\//i.test(relPosix)) bonus += 30;
  if (groupLenses.includes('data') && DATA_FILE.test(relPosix)) bonus += 30;
  if (groupLenses.includes('ops') && OPS_FILE.test(relPosix)) bonus += 25;
  if (groupLenses.includes('deps') && MANIFEST_FILE.test(relPosix)) bonus += 25;
  if (groupLenses.includes('security') && /(?:auth|sec|guard|hook|crypto|token|secret|perm|policy|env)/i.test(relPosix)) bonus += 25;
  if (groupLenses.includes('api') && /(?:api|route|router|server|client|sdk|index|exports)/i.test(relPosix)) bonus += 20;
  if (groupLenses.includes('correctness') && !TEST_FILE.test(relPosix) && !DOC_FILE.test(relPosix)) bonus += 15;
  if (groupLenses.includes('maintainability') && !TEST_FILE.test(relPosix) && !DOC_FILE.test(relPosix)) bonus += 10;
  if (groupLenses.includes('performance') && !TEST_FILE.test(relPosix) && !DOC_FILE.test(relPosix)) bonus += 10;
  return bonus;
}

/**
 * Computes deterministic audit scope, lenses, auditor groups, hotspot-ranked coverage partitions, and conventions.
 */
export function computeAuditScope({ cwd = process.cwd(), path: relPath, lenses: explicitLenses, budget = false } = {}) {
  const { rootReal, scopeDir, scopeLabel } = resolveScopeDir(cwd, relPath);
  const { files, inGitRepo } = listFiles(rootReal, scopeDir, scopeLabel);
  const { deps, entryPoints, signals, conventions } = inspectManifests(files, rootReal);
  const detected = detectLenses(files, { deps, signals });

  let lenses;
  let skipped;
  if (explicitLenses !== undefined && explicitLenses !== null && explicitLenses !== '') {
    const selected = parseExplicitLenses(explicitLenses);
    const selectedSet = new Set(selected);
    lenses = selected.map((id) => ({ id, reason: 'requested via --lenses' }));
    skipped = ALL_LENSES
      .filter((id) => !selectedSet.has(id))
      .map((id) => ({ id, reason: 'not selected via --lenses' }));
  } else {
    lenses = ALL_LENSES
      .filter((id) => detected.active.has(id))
      .map((id) => ({ id, reason: detected.active.get(id) }));
    skipped = ALL_LENSES
      .filter((id) => !detected.active.has(id))
      .map((id) => ({ id, reason: detected.skipped.get(id) ?? 'not detected' }));
  }

  const activeSet = new Set(lenses.map((l) => l.id));
  const templateGroups = budget ? BUDGET_GROUPS : DEFAULT_GROUPS;
  const maxFiles = budget ? 30 : 60;
  const maxLines = budget ? 3000 : 6000;

  const { counts: churnCounts, skipped: churnSkipped } = gitChurn90d(rootReal, scopeLabel, inGitRepo);
  const sourceFiles = files.filter((f) => !BINARY_EXT.test(f.rel) && !f.rel.startsWith('.claude/auto-build-'));
  const allRelSet = new Set(sourceFiles.map((f) => f.rel));

  const ranked = sourceFiles.map((f) => {
    const lines = countLines(f.abs, f.bytes);
    const isEntry = entryPoints.has(f.rel) || /(?:^|\/)(?:index|main|cli|server|app)\.[a-z0-9]+$/i.test(f.rel);
    const churn = churnCounts.get(f.rel) ?? 0;
    const testLess = !TEST_FILE.test(f.rel) && !DOC_FILE.test(f.rel) && !hasMatchingTest(f.rel, allRelSet);
    const hotspot = (isEntry ? 50 : 0)
      + Math.min(30, Math.floor(lines / 25))
      + Math.min(40, churn * 8)
      + (testLess ? 15 : 0);
    return { rel: f.rel, lines, hotspot };
  });

  const assignedSet = new Set();
  const groups = [];
  for (const spec of templateGroups) {
    const groupLenses = spec.lenses.filter((id) => activeSet.has(id));
    if (!groupLenses.length) continue;
    const ordered = [...ranked].sort((a, b) => {
      const scoreB = b.hotspot + fileAffinityForLenses(b.rel, groupLenses);
      const scoreA = a.hotspot + fileAffinityForLenses(a.rel, groupLenses);
      return scoreB - scoreA || a.rel.localeCompare(b.rel);
    });
    const picked = [];
    let totalLines = 0;
    for (const item of ordered) {
      if (picked.length >= maxFiles) break;
      if (picked.length > 0 && totalLines + item.lines > maxLines) continue;
      picked.push(item.rel);
      totalLines += item.lines;
      assignedSet.add(item.rel);
    }
    groups.push({ id: spec.id, lenses: groupLenses, files: picked, lines: totalLines });
  }

  const unassignedDirs = new Set();
  for (const item of ranked) {
    if (assignedSet.has(item.rel)) continue;
    const relFromScope = scopeLabel === '.' ? item.rel : toPosix(path.posix.relative(scopeLabel, item.rel));
    const slash = relFromScope.indexOf('/');
    unassignedDirs.add(slash >= 0 ? relFromScope.slice(0, slash) : relFromScope);
  }

  return {
    scope: scopeLabel,
    projectTypes: detected.projectTypes,
    lenses,
    skipped,
    groups,
    coverage: {
      totalFiles: ranked.length,
      assignedFiles: assignedSet.size,
      unassigned: [...unassignedDirs].sort(),
    },
    conventions,
    ...(churnSkipped ? { notes: ['git 90-day churn unavailable; ranked by entry points, size, and test coverage'] } : {}),
  };
}

export function formatAuditScope(result) {
  const lines = [
    `audit-scope ${result.scope} (${result.projectTypes.join(', ')})`,
    `lenses (${result.lenses.length}): ${result.lenses.map((l) => l.id).join(', ')}`,
    `skipped (${result.skipped.length}): ${result.skipped.map((s) => `${s.id} (${s.reason})`).join('; ') || 'none'}`,
    `groups (${result.groups.length}):`,
    ...result.groups.map((g) => `  ${g.id} [${g.lenses.join('+')}]: ${g.files.length} file(s), ${g.lines} lines`),
    `coverage: ${result.coverage.assignedFiles}/${result.coverage.totalFiles} files`
      + (result.coverage.unassigned.length ? ` (unassigned: ${result.coverage.unassigned.join(', ')})` : ''),
    `conventions: ${result.conventions.join(', ') || 'none'}`,
  ];
  if (result.notes?.length) lines.push(...result.notes.map((n) => `note: ${n}`));
  return lines.join('\n');
}
