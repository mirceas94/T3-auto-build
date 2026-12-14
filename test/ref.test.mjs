import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RULES, getReference } from '../lib/ref.mjs';
import { renderSkill } from '../lib/render.mjs';
import { resolveTiers, toConfig } from '../lib/plans.mjs';
import { ROOT, sandbox, write } from './helpers.mjs';

test('auto-build-rules.md includes compact two-sided test check, L2/L3 edge-case hunt, and entry-point verdict triage', (t) => {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { preset: 'custom' }));
  const rules = getReference('rules', { configDir: box.target });
  assert.equal(rules, RULES);

  // Two-sided test check
  assert.match(rules, /two-sided test check/i);
  assert.match(rules, /hollow\/weak tests/i);
  assert.match(rules, /unnecessary tests/i);

  // Compact L2/L3 Edge-Case Hunt checklist
  for (const trigger of [
    'emptiness/bounds',
    'idempotency/replay',
    'existing/legacy data',
    'concurrency/partial writes',
    'failure paths',
    'time/expiry boundaries',
    'build vs dev',
  ]) {
    assert.ok(rules.includes(trigger), `missing edge-case trigger: ${trigger}`);
  }

  // Entry-point proof & verdict triage
  assert.match(rules, /reachability from a real entry point/i);
  for (const verdict of ['CONFIRMED', 'PLAUSIBLE', 'UNREACHABLE', 'INTENDED']) {
    assert.ok(rules.includes(verdict), `missing triage classification: ${verdict}`);
  }

  // State ref documents path-scoped lessons
  const state = getReference('state', { configDir: box.target });
  assert.match(state, /path-scoped lessons/i);
});

test('rendered SKILL.md stays well under 8192 bytes with zero QA-rule bloat', () => {
  const tmpl = fs.readFileSync(path.join(ROOT, 'skills', 'auto-build', 'SKILL.md.tmpl'), 'utf8');
  const config = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'ultra-20x' }), { preset: 'custom' });
  const rendered = renderSkill(tmpl, config, '~/.claude');
  const bytes = Buffer.byteLength(rendered, 'utf8');
  assert.ok(bytes < 8192, `rendered SKILL.md is ${bytes} bytes (limit 8192)`);
  // QA rules live in auto-build-rules.md, not SKILL.md
  assert.equal(rendered.includes('emptiness/bounds'), false);
  assert.equal(rendered.includes('two-sided test check'), false);
});
