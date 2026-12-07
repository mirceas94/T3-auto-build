import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { findingFingerprint, formatAuditReport, renderAuditReport } from '../lib/audit-report.mjs';
import { json, read, sandbox, write } from './helpers.mjs';

function sampleAudit(findings, extra = {}) {
  return {
    schemaVersion: 1,
    scope: '.',
    lenses: [{ id: 'correctness', reason: 'always on' }, { id: 'security', reason: 'always on' }, { id: 'deps', reason: 'manifest' }],
    skipped: [{ id: 'ui', reason: 'no UI files' }],
    coverage: { totalFiles: 12, assignedFiles: 12, unassigned: [] },
    checks: [{ command: 'npm test', result: 'pass (42/42)' }],
    models: [{ step: 'G1', provider: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
    dropped: 1,
    findings,
    ...extra,
  };
}

const F1 = {
  severity: 'Bug', confidence: 'High', effort: 'S', lens: 'correctness',
  file: 'lib/a.mjs', line: 10, title: 'Null dereference on empty input',
  evidence: 'foo(null) throws TypeError', fix: 'Guard null input',
};
const F2 = {
  severity: 'Risk', confidence: 'Medium', effort: 'M', lens: 'security',
  file: 'lib/b.mjs', line: 25, title: 'Unbounded read size',
  evidence: 'reads entire file into memory', fix: 'Cap at 512 KiB',
};
const F3 = {
  severity: 'Improvement', confidence: 'Low', effort: 'L', lens: 'correctness',
  file: 'lib/c.mjs', line: 5, title: 'Simplify helper',
  evidence: 'duplicated loop', fix: 'Extract helper',
};

test('audit-report first run marks all New, sorts by severity/confidence/effort, and caps at 100 lines', (t) => {
  const box = sandbox(t);
  const nextPath = path.join(box.dir, '.claude', 'auto-build-audit.next.json');
  write(nextPath, sampleAudit([F3, F2, F1]));

  const res = renderAuditReport({ cwd: box.dir });
  assert.equal(res.ok, true);
  assert.equal(res.promoted, true);
  assert.deepEqual(res.counts, { total: 3, new: 3, open: 0, fixed: 0, dropped: 1 });
  assert.deepEqual(res.findings.map((f) => f.severity), ['Bug', 'Risk', 'Improvement']);
  assert.ok(res.findings.every((f) => f.status === 'New'));
  assert.match(res.findings[0].fingerprint, /^[a-f0-9]{16}$/);
  assert.equal(fs.existsSync(nextPath), false, '.next.json promoted');
  assert.equal(fs.existsSync(path.join(box.dir, '.claude', 'auto-build-audit.json')), true);
  assert.equal(fs.existsSync(path.join(box.dir, '.claude', 'auto-build-audit.prev.json')), false);

  const md = read(res.reportPath);
  const lines = md.trimEnd().split('\n');
  assert.ok(lines.length <= 100, `report has ${lines.length} lines (>100)`);
  assert.match(md, /Files reviewed: 12\/12/);
  assert.match(md, /Dropped by verification: 1/);
  assert.match(md, /Not checked:.*live UI/);
  assert.match(formatAuditReport(res), /^audit-report OK/);
});

test('audit-report tracks Open (across moved lines), New, Fixed, and idempotent re-render', (t) => {
  const box = sandbox(t);
  const claude = path.join(box.dir, '.claude');
  write(path.join(claude, 'auto-build-audit.next.json'), sampleAudit([F1, F2]));
  assert.equal(renderAuditReport({ cwd: box.dir }).ok, true);

  // Move F1 from line 10 to line 99 (same fingerprint), drop F2 (Fixed), add F3 (New).
  const movedF1 = { ...F1, line: 99 };
  assert.equal(findingFingerprint(F1), findingFingerprint(movedF1));
  write(path.join(claude, 'auto-build-audit.next.json'), sampleAudit([movedF1, F3]));

  const second = renderAuditReport({ cwd: box.dir });
  assert.equal(second.ok, true);
  assert.deepEqual(second.counts, { total: 2, new: 1, open: 1, fixed: 1, dropped: 1 });
  assert.equal(second.findings.find((f) => f.title === F1.title).status, 'Open');
  assert.equal(second.findings.find((f) => f.title === F3.title).status, 'New');
  assert.equal(second.fixed[0].title, F2.title);
  assert.equal(fs.existsSync(path.join(claude, 'auto-build-audit.prev.json')), true);

  const md = read(second.reportPath);
  assert.match(md, /Fixed since last audit \(1\):.*Unbounded read size/);

  // Idempotent re-render from .json without .next.json must not clobber .prev.json.
  const prevBefore = read(path.join(claude, 'auto-build-audit.prev.json'));
  const rerender = renderAuditReport({ cwd: box.dir });
  assert.equal(rerender.ok, true);
  assert.equal(rerender.promoted, false);
  assert.equal(read(path.join(claude, 'auto-build-audit.prev.json')), prevBefore);
  assert.deepEqual(rerender.counts, second.counts);
});

test('audit-report enforces <=40 rows and <=100 lines with overflow note', (t) => {
  const box = sandbox(t);
  const many = Array.from({ length: 50 }, (_, i) => ({
    ...F3,
    file: `lib/f${String(i).padStart(2, '0')}.mjs`,
    title: `Improvement ${i}`,
  }));
  write(path.join(box.dir, '.claude', 'auto-build-audit.next.json'), sampleAudit(many));
  const res = renderAuditReport({ cwd: box.dir });
  assert.equal(res.ok, true);
  const md = read(res.reportPath);
  const lines = md.trimEnd().split('\n');
  assert.ok(lines.length <= 100, `expected <=100 lines, got ${lines.length}`);
  assert.match(md, /\+10 more finding\(s\) in `\.claude\/auto-build-audit\.json`/);
  assert.equal(json(path.join(box.dir, '.claude', 'auto-build-audit.json')).findings.length, 50);
});

test('invalid audit JSON exits 1 and preserves prior .json and .prev.json untouched', (t) => {
  const box = sandbox(t);
  const claude = path.join(box.dir, '.claude');
  write(path.join(claude, 'auto-build-audit.json'), sampleAudit([F1]));
  write(path.join(claude, 'auto-build-audit.prev.json'), sampleAudit([F2]));
  const currBefore = read(path.join(claude, 'auto-build-audit.json'));
  const prevBefore = read(path.join(claude, 'auto-build-audit.prev.json'));

  write(path.join(claude, 'auto-build-audit.next.json'), { schemaVersion: 2, scope: '' });
  const cliRes = box.cli('audit-report', '--cwd', box.dir, '--json');
  assert.equal(cliRes.status, 1);
  assert.equal(JSON.parse(cliRes.stdout).ok, false);
  assert.equal(read(path.join(claude, 'auto-build-audit.json')), currBefore);
  assert.equal(read(path.join(claude, 'auto-build-audit.prev.json')), prevBefore);
});

test('audit-report refuses symlinked .claude directory', (t) => {
  const box = sandbox(t);
  const outside = path.join(box.dir, 'outside');
  write(path.join(outside, 'auto-build-audit.next.json'), sampleAudit([F1]));
  const project = path.join(box.dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(project, '.claude'), 'junction');
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return t.skip(`cannot create links: ${error.code}`);
    throw error;
  }
  assert.throws(() => renderAuditReport({ cwd: project }), /symlink|outside/);
  assert.equal(fs.existsSync(path.join(outside, 'auto-build-audit.md')), false);
});

test('audit-report clears stale .prev.json when .json is absent, honors liveUiChecked, and rejects invalid effort', (t) => {
  const box = sandbox(t);
  const claude = path.join(box.dir, '.claude');
  write(path.join(claude, 'auto-build-audit.prev.json'), sampleAudit([F2]));
  write(path.join(claude, 'auto-build-audit.next.json'), sampleAudit([F1], { liveUiChecked: true }));

  const res = renderAuditReport({ cwd: box.dir });
  assert.equal(res.ok, true);
  assert.deepEqual(res.counts, { total: 1, new: 1, open: 0, fixed: 0, dropped: 1 });
  assert.equal(fs.existsSync(path.join(claude, 'auto-build-audit.prev.json')), false, 'stale .prev.json removed');
  assert.doesNotMatch(read(res.reportPath), /Not checked:.*live UI/);

  write(path.join(claude, 'auto-build-audit.next.json'), sampleAudit([F1], {
    models: [{ step: 'G1', provider: 'claude', model: 'claude-opus-5-5', effort: 123 }],
  }));
  const badEffort = renderAuditReport({ cwd: box.dir });
  assert.equal(badEffort.ok, false);
});
