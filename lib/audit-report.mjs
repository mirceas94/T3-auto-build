// Project audit delta renderer behind `t3-auto-build audit-report`. Node >=22, node:* only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isObject, lockError, parseJson, withFileLock } from '../hooks/_shared.mjs';
import { RUN_FILES_GLOB, repairExclude } from './gitexclude.mjs';
import { CliError } from './paths.mjs';

const NEXT_FILE = 'auto-build-audit.next.json';
const CURRENT_FILE = 'auto-build-audit.json';
const PREV_FILE = 'auto-build-audit.prev.json';
const REPORT_FILE = 'auto-build-audit.md';

const SEVERITIES = ['Bug', 'Risk', 'Improvement'];
const CONFIDENCES = ['High', 'Medium', 'Low'];
const EFFORTS = ['S', 'M', 'L'];
const MAX_TABLE_ROWS = 40;
const MAX_REPORT_LINES = 100;

const cleanCell = (value, max = 140) =>
  String(value ?? '').replace(/[\r\n\t\p{Cc}\p{Cf}]+/gu, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim().slice(0, max);

const normalizeFile = (file) => String(file ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** Deterministic 16-hex SHA-256 fingerprint excluding line number so moved code still matches. */
export function findingFingerprint({ lens, file, title }) {
  const normLens = String(lens ?? '').trim().toLowerCase();
  const normFile = normalizeFile(file);
  const normTitle = String(title ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return crypto.createHash('sha256').update(`${normLens}\0${normFile}\0${normTitle}`).digest('hex').slice(0, 16);
}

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

function safeClaudeFile(cwd, name) {
  const { claude, exists } = safeClaudeDir(cwd);
  const file = path.join(claude, name);
  if (!exists) return { file, stat: null };
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== file) {
      throw new CliError(`${file} is a symlink or not a regular file; refusing to use it`);
    }
  }
  return { file, stat };
}

function writeSafeAtomic(cwd, name, content) {
  const { claude } = safeClaudeDir(cwd);
  fs.mkdirSync(claude, { recursive: true });
  safeClaudeFile(cwd, name);
  const target = path.join(claude, name);
  const tmp = path.join(claude, `.${name}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, content, { flag: 'wx' });
  try {
    safeClaudeFile(cwd, name);
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw error;
  }
  return target;
}

const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const isNonEmptyStr = (v) => typeof v === 'string' && v.trim() !== '';

function normalizeLensItem(item) {
  if (typeof item === 'string' && item.trim()) return { id: item.trim(), reason: '' };
  if (isObject(item) && isNonEmptyStr(item.id)) {
    return { id: item.id.trim(), reason: typeof item.reason === 'string' ? item.reason.trim() : '' };
  }
  return null;
}

/** Validates raw audit JSON against schemaVersion 1 and returns `{ valid, errors, data }`. */
export function validateAuditData(raw) {
  const errors = [];
  if (!isObject(raw)) return { valid: false, errors: ['audit JSON must be an object'], data: null };
  if (raw.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!isNonEmptyStr(raw.scope)) errors.push('scope must be a non-empty string');

  let lenses = [];
  if (!Array.isArray(raw.lenses)) errors.push('lenses must be an array');
  else {
    lenses = raw.lenses.map(normalizeLensItem);
    if (lenses.some((item) => !item)) errors.push('lenses entries must be non-empty strings or { id, reason? }');
  }

  let skipped = [];
  if (!Array.isArray(raw.skipped)) errors.push('skipped must be an array');
  else {
    skipped = raw.skipped.map(normalizeLensItem);
    if (skipped.some((item) => !item)) errors.push('skipped entries must be non-empty strings or { id, reason? }');
  }

  if (!isObject(raw.coverage) || !isNonNegInt(raw.coverage.totalFiles) || !isNonNegInt(raw.coverage.assignedFiles)) {
    errors.push('coverage must have non-negative integer totalFiles and assignedFiles');
  }

  if (!Array.isArray(raw.checks) || raw.checks.some((c) => !isObject(c) || !isNonEmptyStr(c.command) || !isNonEmptyStr(c.result))) {
    errors.push('checks must be an array of { command, result }');
  }

  if (!Array.isArray(raw.models) || raw.models.some((m) => !isObject(m) || !isNonEmptyStr(m.step) || !isNonEmptyStr(m.provider) || !isNonEmptyStr(m.model) || (m.effort !== undefined && !isNonEmptyStr(m.effort)))) {
    errors.push('models must be an array of { step, provider, model, effort? } (effort must be a non-empty string if present)');
  }

  if (raw.liveUiChecked !== undefined && typeof raw.liveUiChecked !== 'boolean') {
    errors.push('liveUiChecked must be a boolean if present');
  }

  if (!isNonNegInt(raw.dropped)) errors.push('dropped must be a non-negative integer');

  const findings = [];
  if (!Array.isArray(raw.findings)) {
    errors.push('findings must be an array');
  } else {
    raw.findings.forEach((f, idx) => {
      if (!isObject(f)) { errors.push(`findings[${idx}] must be an object`); return; }
      if (!SEVERITIES.includes(f.severity)) errors.push(`findings[${idx}].severity must be ${SEVERITIES.join('|')}`);
      if (!CONFIDENCES.includes(f.confidence)) errors.push(`findings[${idx}].confidence must be ${CONFIDENCES.join('|')}`);
      if (!EFFORTS.includes(f.effort)) errors.push(`findings[${idx}].effort must be ${EFFORTS.join('|')}`);
      if (!isNonEmptyStr(f.lens)) errors.push(`findings[${idx}].lens must be a non-empty string`);
      if (!isNonEmptyStr(f.file)) errors.push(`findings[${idx}].file must be a non-empty string`);
      if (!isNonNegInt(f.line)) errors.push(`findings[${idx}].line must be a non-negative integer`);
      if (!isNonEmptyStr(f.title)) errors.push(`findings[${idx}].title must be a non-empty string`);
      if (!isNonEmptyStr(f.evidence)) errors.push(`findings[${idx}].evidence must be a non-empty string`);
      if (!isNonEmptyStr(f.fix)) errors.push(`findings[${idx}].fix must be a non-empty string`);
      if (errors.length === 0) {
        const file = normalizeFile(f.file);
        const normalized = {
          fingerprint: findingFingerprint({ lens: f.lens, file, title: f.title }),
          severity: f.severity,
          confidence: f.confidence,
          effort: f.effort,
          lens: f.lens.trim(),
          file,
          line: f.line,
          title: f.title.trim(),
          evidence: f.evidence.trim(),
          fix: f.fix.trim(),
        };
        findings.push(normalized);
      }
    });
  }

  if (errors.length) return { valid: false, errors, data: null };
  return {
    valid: true,
    errors: [],
    data: {
      schemaVersion: 1,
      scope: raw.scope.trim(),
      lenses,
      skipped,
      coverage: {
        totalFiles: raw.coverage.totalFiles,
        assignedFiles: raw.coverage.assignedFiles,
        unassigned: Array.isArray(raw.coverage.unassigned) ? raw.coverage.unassigned.map(String) : [],
      },
      checks: raw.checks.map((c) => ({ command: c.command.trim(), result: c.result.trim() })),
      models: raw.models.map((m) => ({
        step: m.step.trim(),
        provider: m.provider.trim(),
        model: m.model.trim(),
        ...(isNonEmptyStr(m.effort) ? { effort: m.effort.trim() } : {}),
      })),
      dropped: raw.dropped,
      findings,
      ...(typeof raw.liveUiChecked === 'boolean' ? { liveUiChecked: raw.liveUiChecked } : {}),
      ...(Array.isArray(raw.notChecked) ? { notChecked: raw.notChecked.filter(isNonEmptyStr).map((s) => s.trim()) } : {}),
    },
  };
}

function sortFindings(findings) {
  return [...findings].sort((a, b) =>
    SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
    || CONFIDENCES.indexOf(a.confidence) - CONFIDENCES.indexOf(b.confidence)
    || EFFORTS.indexOf(a.effort) - EFFORTS.indexOf(b.effort)
    || a.file.localeCompare(b.file)
    || a.line - b.line
    || a.title.localeCompare(b.title));
}

function readPreviousFindings(cwd) {
  const { file, stat } = safeClaudeFile(cwd, PREV_FILE);
  if (!stat) return null;
  try {
    const parsed = parseJson(fs.readFileSync(file, 'utf8'));
    if (!isObject(parsed) || !Array.isArray(parsed.findings)) return null;
    const map = new Map();
    for (const f of parsed.findings) {
      if (!isObject(f)) continue;
      const fp = isNonEmptyStr(f.fingerprint) ? f.fingerprint.trim() : findingFingerprint(f);
      map.set(fp, f);
    }
    return map;
  } catch {
    return null;
  }
}

function renderMarkdown(data, annotated, fixed) {
  const lensNames = data.lenses.map((l) => l.id);
  const skippedText = data.skipped.length
    ? data.skipped.map((s) => (s.reason ? `${s.id} (${cleanCell(s.reason, 40)})` : s.id)).join(', ')
    : 'none';
  const checksText = data.checks.length
    ? data.checks.map((c) => `\`${cleanCell(c.command, 40)}\`: ${cleanCell(c.result, 30)}`).join('; ')
    : 'none';
  const modelsText = data.models.length
    ? data.models.map((m) => `${cleanCell(m.step, 20)}=${cleanCell(m.provider, 15)}:${cleanCell(m.model, 30)}${m.effort ? `@${m.effort}` : ''}`).join(', ')
    : 'none';

  const byLens = new Map(lensNames.map((id) => [id, { Bug: 0, Risk: 0, Improvement: 0 }]));
  for (const f of annotated) {
    if (!byLens.has(f.lens)) byLens.set(f.lens, { Bug: 0, Risk: 0, Improvement: 0 });
    byLens.get(f.lens)[f.severity] += 1;
  }
  const healthParts = [...byLens.entries()].map(([id, c]) => `${id} (${c.Bug}B/${c.Risk}R/${c.Improvement}I)`);

  const notChecked = new Set(data.notChecked ?? []);
  if (lensNames.includes('deps')) notChecked.add('live dependency vulnerability advisories (offline deps lens only)');
  const liveChecked = data.liveUiChecked === true || data.checks.some((c) => /live\s+ui|preview/i.test(c.command));
  if (!liveChecked) notChecked.add('live UI');

  const headerLines = [
    `# Project Audit — ${cleanCell(data.scope, 80)}`,
    `Lenses: ${lensNames.join(', ') || 'none'} | Skipped: ${skippedText} | Files reviewed: ${data.coverage.assignedFiles}/${data.coverage.totalFiles}`,
    `Checks: ${checksText}`,
    `Models: ${modelsText}`,
    `Health: ${healthParts.join(', ') || 'none'}`,
    '',
    '| # | Status | Severity | Confidence | Effort | Lens | file:line | Evidence | Suggested fix |',
    '|---|---|---|---|---|---|---|---|---|',
  ];

  const footerLines = [];
  if (fixed.length) {
    const fixedSummary = fixed.slice(0, 10).map((f) => `${cleanCell(f.title, 40)} (${cleanCell(f.file, 40)})`).join('; ');
    const moreFixed = fixed.length > 10 ? ` (+${fixed.length - 10} more)` : '';
    footerLines.push(`Fixed since last audit (${fixed.length}): ${fixedSummary}${moreFixed}`);
  } else {
    footerLines.push('Fixed since last audit: none');
  }
  footerLines.push(`Dropped by verification: ${data.dropped}`);
  footerLines.push(`Not checked: ${[...notChecked].join('; ') || 'none'}`);
  footerLines.push('Next: run `$auto-build fix audit findings <ids>` (e.g. `1,3`) to fix selected rows in a normal build run.');

  // Reserve 1 line for overflow note if needed so total never exceeds MAX_REPORT_LINES (100).
  const maxBodyRows = Math.min(MAX_TABLE_ROWS, MAX_REPORT_LINES - headerLines.length - footerLines.length - 2);
  const shown = annotated.slice(0, Math.max(0, maxBodyRows));
  const overflow = annotated.length - shown.length;

  const rowLines = shown.map((f, i) =>
    `| ${i + 1} | ${f.status} | ${f.severity} | ${f.confidence} | ${f.effort} | ${cleanCell(f.lens, 20)} | \`${cleanCell(f.file, 50)}:${f.line}\` | ${cleanCell(f.title, 50)}: ${cleanCell(f.evidence, 90)} | ${cleanCell(f.fix, 90)} |`);

  const lines = [
    ...headerLines,
    ...(rowLines.length ? rowLines : ['| - | - | - | - | - | - | - | No findings | - |']),
    ...(overflow > 0 ? [`_+${overflow} more finding(s) in \`.claude/${CURRENT_FILE}\`_`] : []),
    '',
    ...footerLines,
  ];
  return `${lines.slice(0, MAX_REPORT_LINES).join('\n')}\n`;
}

/**
 * Validates `.claude/auto-build-audit.next.json` (or `.json` for idempotent re-renders),
 * atomically rotates `.json` -> `.prev.json` and promotes `.next.json` -> `.json`,
 * computes `New` / `Open` / `Fixed` delta by SHA-256 fingerprint, and writes `.claude/auto-build-audit.md` (<=100 lines).
 */
export function renderAuditReport({ cwd = process.cwd(), timeoutMs } = {}) {
  const { claude, exists } = safeClaudeDir(cwd);
  if (!exists) {
    return { ok: false, errors: [`no audit JSON found (.claude/${NEXT_FILE} or .claude/${CURRENT_FILE})`] };
  }
  const lockTarget = path.join(claude, CURRENT_FILE);
  const lockOpts = timeoutMs === undefined ? undefined : { timeoutMs };
  try {
    return withFileLock(lockTarget, (stillHeld) => {
      safeClaudeDir(cwd);
      const nextInfo = safeClaudeFile(cwd, NEXT_FILE);
      const currInfo = safeClaudeFile(cwd, CURRENT_FILE);
      const prevInfo = safeClaudeFile(cwd, PREV_FILE);
      safeClaudeFile(cwd, REPORT_FILE);

      const promoting = Boolean(nextInfo.stat);
      const sourceFile = promoting ? nextInfo.file : currInfo.stat ? currInfo.file : null;
      if (!sourceFile) {
        return { ok: false, errors: [`no audit JSON found (.claude/${NEXT_FILE} or .claude/${CURRENT_FILE})`] };
      }

      let parsed;
      try {
        parsed = parseJson(fs.readFileSync(sourceFile, 'utf8'));
      } catch (error) {
        return { ok: false, errors: [`${path.basename(sourceFile)} is not valid JSON (${error.code ?? error.name})`] };
      }

      const validated = validateAuditData(parsed);
      if (!validated.valid) return { ok: false, errors: validated.errors };

      const data = validated.data;
      data.findings = sortFindings(data.findings);

      if (!stillHeld()) throw lockError(`lost lock ${path.basename(lockTarget)}.lock before promotion`);

      // Atomic rotation: when promoting .next.json, rotate existing .json -> .prev.json;
      // if no prior .json exists, remove any stale .prev.json so this baseline starts fresh (all New).
      if (promoting) {
        if (currInfo.stat) {
          const prevContent = fs.readFileSync(currInfo.file, 'utf8');
          writeSafeAtomic(cwd, PREV_FILE, prevContent);
        } else if (prevInfo.stat) {
          fs.unlinkSync(prevInfo.file);
        }
        writeSafeAtomic(cwd, CURRENT_FILE, `${JSON.stringify(data, null, 2)}\n`);
        try {
          fs.unlinkSync(nextInfo.file);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }

      const prevMap = readPreviousFindings(cwd);
      const currentSet = new Set(data.findings.map((f) => f.fingerprint));
      const annotated = data.findings.map((f) => ({
        ...f,
        status: prevMap && prevMap.has(f.fingerprint) ? 'Open' : 'New',
      }));
      const fixed = prevMap
        ? [...prevMap.entries()]
          .filter(([fp]) => !currentSet.has(fp))
          .map(([fp, f]) => ({
            fingerprint: fp,
            severity: f.severity ?? 'Improvement',
            lens: f.lens ?? '',
            file: normalizeFile(f.file ?? ''),
            line: Number.isInteger(f.line) ? f.line : 0,
            title: String(f.title ?? ''),
          }))
        : [];

      if (!stillHeld()) throw lockError(`lost lock ${path.basename(lockTarget)}.lock before writing report`);
      const markdown = renderMarkdown(data, annotated, fixed);
      const reportPath = writeSafeAtomic(cwd, REPORT_FILE, markdown);
      try {
        repairExclude(cwd, true, path.join('.claude', REPORT_FILE), RUN_FILES_GLOB);
      } catch {
        // Non-fatal outside git.
      }

      return {
        ok: true,
        promoted: promoting,
        reportPath,
        scope: data.scope,
        counts: {
          total: annotated.length,
          new: annotated.filter((f) => f.status === 'New').length,
          open: annotated.filter((f) => f.status === 'Open').length,
          fixed: fixed.length,
          dropped: data.dropped,
        },
        findings: annotated,
        fixed,
        errors: [],
      };
    }, lockOpts);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error?.code === 'ELOCKED') throw new CliError(`${lockTarget}: ${error.message}`);
    throw error;
  }
}

export function formatAuditReport(result) {
  if (!result.ok) {
    return ['audit-report FAILED:', ...(result.errors ?? []).map((e) => `  - ${e}`)].join('\n');
  }
  const { counts } = result;
  return `audit-report OK (${result.scope}): ${counts.total} finding(s) (${counts.new} New, ${counts.open} Open), ${counts.fixed} Fixed, ${counts.dropped} dropped -> ${result.reportPath}`;
}
