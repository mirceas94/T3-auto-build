import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CATALOG_OVERRIDES_FILE, RETIRED_MODELS, loadCatalogOverrides, validateCatalogOverrides } from '../hooks/_catalog.mjs';
import { RUNTIME_SNAPSHOT_FILE, loadConfig } from '../hooks/_shared.mjs';
import { completeConfig } from '../lib/install.mjs';
import { fileHash } from '../lib/manifest.mjs';
import { bandOf, effortOf, isOverflow, ladderBand, resolveTiers, toConfig } from '../lib/plans.mjs';
import { runPreflight } from '../lib/preflight.mjs';
import { renderSkill } from '../lib/render.mjs';
import { json, read, sandbox, write } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_TEMPLATE = fs.readFileSync(path.join(root, 'skills', 'auto-build', 'SKILL.md.tmpl'), 'utf8');

const VALID = {
  models: [
    { provider: 'codex', model: 'gpt-7-nova', pool: 'standard', scarceQuota: false, family: 'gpt-nova', version: '7' },
    { provider: 'antigravity', model: 'claude-sonnet-5-5', pool: 'third-party-claude', crossHosted: true },
  ],
  retiredModels: ['old-1', 'older-*'],
  aliases: { 'Nova Seven': 'gpt-7-nova', 'Claude Opus 5.5': 'claude-opus-5-5' },
};

/** Invalid, and nothing but a well-formed retiredModels list survives. */
function rejected(raw, reason) {
  const result = validateCatalogOverrides(raw);
  assert.equal(result.valid, false, JSON.stringify(raw));
  assert.match(result.errors.join('; '), reason, JSON.stringify(raw));
  assert.deepEqual(Object.keys(result.overrides).filter((key) => key !== 'retiredModels'), []);
  return result;
}

test('valid overrides pass through unchanged', () => {
  assert.deepEqual(validateCatalogOverrides(VALID), { valid: true, overrides: VALID, errors: [] });
  assert.deepEqual(validateCatalogOverrides({}), { valid: true, overrides: {}, errors: [] });
});

test('wrong shapes and unknown keys are rejected', () => {
  for (const raw of [null, [], 'x', 3]) rejected(raw, /JSON object/);
  rejected({ allowlist: {} }, /unknown key/);
  rejected({ models: {} }, /"models" must be a list/);
  rejected({ retiredModels: 'old' }, /"retiredModels" must be/);
  rejected({ aliases: [] }, /"aliases" must be an object/);
  rejected({ models: [{ provider: 'codex' }] }, /needs "provider" and "model"/);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7', extra: 1 }] }, /invalid model field/);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7', pool: 'free' }] }, /invalid model field/);
});

test('an unknown provider is rejected', () => {
  rejected({ models: [{ provider: 'openai', model: 'gpt-7-nova' }] }, /invalid model field "provider"/);
});

test('built-in retired models cannot be brought back', () => {
  for (const model of ['gpt-5.4', 'GPT 5.5 Pro', 'claude-4.6-opus', 'gemini-4-argon']) {
    rejected({ retiredModels: [], models: [{ provider: 'codex', model, crossHosted: true }] }, /retired model cannot be added/);
    rejected({ aliases: { 'my-model': model } }, /retired model/);
  }
  rejected({ retiredModels: ['old-1'], models: [{ provider: 'codex', model: 'old-1' }] }, /retired model cannot be added/);
});

test('alias cycles are rejected', () => {
  rejected({ aliases: { a: 'b', b: 'a' } }, /alias cycle/);
  rejected({ aliases: { a: 'b', b: 'c', c: 'a' } }, /alias cycle/);
  rejected({ aliases: { a: 'a' } }, /alias cycle/);
  rejected({ aliases: { 'A One': 'b-two', 'b two': 'a-one' } }, /alias cycle/);
});

test('provider spoofing through models or aliases is rejected', () => {
  rejected({ models: [{ provider: 'codex', model: 'claude-opus-5-5' }] }, /native to claude/);
  rejected({ models: [{ provider: 'claude', model: 'gpt-9-future' }] }, /native to codex/);
  rejected({ aliases: { 'gpt-6-luna': 'claude-opus-5-5' } }, /spoofs/);
  rejected({ aliases: { 'claude-opus-5-5': 'claude-haiku-5-5' } }, /spoofs/);
  // Two harmless-looking links that join two providers.
  rejected({ aliases: { mine: 'gpt-6-luna', 'gemini-4-neon': 'mine' } }, /spoofs/);
  for (const text of ['{"__proto__":"gpt-6-luna"}', '{"constructor":"gpt-6-luna"}']) {
    rejected({ aliases: JSON.parse(text) }, /invalid alias/);
  }
});

test('a rejected file still tightens the retired list', () => {
  const result = rejected({ retiredModels: ['old-1'], models: 'x' }, /"models"/);
  assert.deepEqual(result.overrides, { retiredModels: ['old-1'] });
});

test('loadCatalogOverrides reads BOM and CRLF files and never throws', (t) => {
  const box = sandbox(t);
  const empty = { valid: true, overrides: {}, errors: [] };
  const file = box.path(CATALOG_OVERRIDES_FILE);
  assert.deepEqual(loadCatalogOverrides(box.target), empty, 'missing file');
  write(file, '﻿ \r\n');
  assert.deepEqual(loadCatalogOverrides(box.target), empty, 'blank file');
  write(file, `﻿${JSON.stringify(VALID, null, 2).replace(/\n/g, '\r\n')}\r\n`);
  assert.deepEqual(loadCatalogOverrides(box.target), { valid: true, overrides: VALID, errors: [] });
  write(file, '{ nope');
  const broken = loadCatalogOverrides(box.target);
  assert.equal(broken.valid, false);
  assert.deepEqual(broken.overrides, {});
  assert.match(broken.errors[0], /unreadable/);
});

function load(t, config, overrides) {
  const box = sandbox(t);
  write(box.path('auto-build.config.json'), config);
  if (overrides !== undefined) write(box.path(CATALOG_OVERRIDES_FILE), overrides);
  const messages = [];
  const spy = t.mock.method(process.stderr, 'write', (text) => messages.push(text));
  const loaded = loadConfig(box.target);
  spy.mock.restore();
  return { config: loaded, stderr: messages.join('') };
}

test('loadConfig merges retired models, aliases, and valid override models for v3 (skipping banned/retired)', (t) => {
  const { config, stderr } = load(t, { schemaVersion: 3, modelIds: { 'Nova Seven': 'mine' } }, VALID);
  assert.deepEqual(config.retiredModels, [...RETIRED_MODELS, 'old-1', 'older-*']);
  assert.deepEqual(config.modelIds, { 'Nova Seven': 'mine', 'Claude Opus 5.5': 'claude-opus-5-5' });
  assert.ok(config.models.some((m) => m.provider === 'codex' && m.model === 'gpt-7-nova'));
  assert.ok(config.models.some((m) => m.provider === 'antigravity' && m.model === 'claude-sonnet-5-5' && m.scarceQuota));
  assert.ok(config.allowlist.Codex.includes('gpt-7-nova'));
  assert.ok(config.allowlist.Antigravity.includes('claude-sonnet-5-5'));
  assert.equal(stderr, '');

  const banned = load(t, { schemaVersion: 3, userBannedModels: ['gpt-7-nova'] }, VALID);
  assert.ok(!banned.config.models.some((m) => m.model === 'gpt-7-nova'));
  assert.ok(!banned.config.allowlist.Codex.includes('gpt-7-nova'));
});

test('bands and effort fields are validated and applied purely in lib/plans.mjs', () => {
  const withMeta = {
    models: [
      {
        provider: 'codex',
        model: 'gpt-7-nova',
        bands: { builderA: 3, auditor: 2, triage: null },
        effort: { builder: 'high', '*': 'medium' },
      },
      {
        provider: 'antigravity',
        model: 'gemini-5-scarce',
        pool: 'third-party-claude',
        scarceQuota: true,
      },
    ],
  };
  assert.equal(validateCatalogOverrides(withMeta).valid, true);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7-nova', bands: { builderA: 4 } }] }, /invalid model field "bands"/);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7-nova', bands: { unknown: 2 } }] }, /invalid model field "bands"/);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7-nova', effort: { builder: 'max' } }] }, /invalid model field "effort"/);
  rejected({ models: [{ provider: 'codex', model: 'gpt-7-nova', effort: { unknown: 'high' } }] }, /invalid model field "effort"/);

  assert.equal(bandOf('codex:gpt-7-nova', 'builderA', withMeta), 3);
  assert.equal(bandOf('codex:gpt-7-nova', 'triage', withMeta), null);
  assert.equal(bandOf('codex:gpt-7-nova', 'tester', withMeta), 1);
  assert.equal(ladderBand('codex:gpt-7-nova', 'builderA', withMeta), 3);
  assert.equal(effortOf('codex:gpt-7-nova', 'builderA', withMeta), 'high');
  assert.equal(effortOf('codex:gpt-7-nova', 'auditor', withMeta), 'medium');
  assert.equal(isOverflow('codex:gpt-7-nova', withMeta), false);

  assert.equal(isOverflow('antigravity:gemini-5-scarce', withMeta), true);
  assert.equal(bandOf('antigravity:gemini-5-scarce', 'triage', withMeta), null);
  assert.equal(bandOf('antigravity:gemini-5-scarce', 'builderA', withMeta), 1);

  const base = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { overrides: withMeta });
  assert.ok(base.allowlist.Codex.includes('gpt-7-nova'));
  assert.ok(base.ladders.builderA.includes('gpt-7-nova@high'));
  assert.ok(!base.ladders.tier1.some((ref) => ref.includes('gpt-7-nova')));
  assert.ok(!base.ladders.tier1.some((ref) => ref.includes('gemini-5-scarce')));
  assert.ok(base.ladders.builderA.indexOf('gpt-7-nova@high') < base.ladders.builderA.indexOf('gemini-5-scarce'));

  const rendered = renderSkill(SKILL_TEMPLATE, base, path.join(os.homedir(), '.claude'));
  assert.ok(rendered.includes('gpt-7-nova'));
  assert.ok(Buffer.byteLength(rendered, 'utf8') <= 8192, `rendered size ${Buffer.byteLength(rendered, 'utf8')} > 8192`);
});

test('overrides flow through preflight, init, runtime snapshot overridesHash, and doctor --fix', async (t) => {
  const box = sandbox(t);
  const initRes = box.cli('init', '--yes', '--skill-targets', 'none', '--claude-tier', 'pro', '--codex-tier', 'plus');
  assert.equal(initRes.status, 0, initRes.stderr);

  const snap0 = json(box.path(RUNTIME_SNAPSHOT_FILE));
  assert.equal(snap0.overridesHash, null);

  const override = {
    models: [
      { provider: 'codex', model: 'gpt-7-nova', bands: { builderA: 3, auditor: 3 }, effort: { builder: 'high' } },
    ],
  };
  write(box.path(CATALOG_OVERRIDES_FILE), override);
  write(box.path('auto-build-availability.json'), {
    schemaVersion: 1, checkedAt: new Date().toISOString(), ttlMs: 3_600_000, models: {},
  });

  const pf = await runPreflight({ configDir: box.target, cwd: box.dir });
  assert.ok(pf.ladders.builderA.includes('gpt-7-nova@high'));

  const docWarn = box.cli('doctor', '--cwd', box.dir);
  assert.equal(docWarn.status, 0, docWarn.stdout + docWarn.stderr);
  assert.match(docWarn.stdout, /catalog\.overrides\.json differs from auto-build-runtime\.json \(overridesHash\)/);
  assert.match(docWarn.stdout, /SKILL\.md is out of sync with catalog\.overrides\.json/);

  const docFix = box.cli('doctor', '--fix', '--yes', '--cwd', box.dir);
  assert.equal(docFix.status, 0, docFix.stdout + docFix.stderr);
  const snap1 = json(box.path(RUNTIME_SNAPSHOT_FILE));
  assert.equal(snap1.overridesHash, fileHash(box.path(CATALOG_OVERRIDES_FILE)));
  assert.ok(snap1.allowlistKeys.includes('codex:gpt-7-nova'));
  const skillText = read(box.path('skills', 'auto-build', 'SKILL.md'));
  assert.ok(skillText.includes('gpt-7-nova'));
  assert.ok(Buffer.byteLength(skillText, 'utf8') <= 8192);

  const docClean = box.cli('doctor', '--cwd', box.dir);
  assert.doesNotMatch(docClean.stdout, /overridesHash|out of sync with catalog\.overrides\.json/);

  const completed = completeConfig(json(box.path('auto-build.config.json')), override);
  assert.ok(completed.allowlist.Codex.includes('gpt-7-nova'));

  // Regression: user edits to primary SKILL.md are preserved when catalog.overrides.json has NOT drifted.
  const skillPath = box.path('skills', 'auto-build', 'SKILL.md');
  const editedSkill = `${read(skillPath)}\n<!-- user note -->\n`;
  write(skillPath, editedSkill);
  const docNoDrift = box.cli('doctor', '--fix', '--yes', '--cwd', box.dir);
  assert.equal(docNoDrift.status, 0, docNoDrift.stdout + docNoDrift.stderr);
  assert.doesNotMatch(docNoDrift.stdout, /out of sync with catalog\.overrides\.json/);
  assert.equal(read(skillPath), editedSkill, 'user edit preserved when overridesHash has not drifted');

  // Regression: toggling catalogOverrides: false triggers drift and cleans SKILL.md + overridesHash -> null.
  const cfgPath = box.path('auto-build.config.json');
  write(cfgPath, { ...json(cfgPath), catalogOverrides: false });
  const docDisabled = box.cli('doctor', '--cwd', box.dir);
  assert.match(docDisabled.stdout, /overridesHash/);
  const fixDisabled = box.cli('doctor', '--fix', '--yes', '--cwd', box.dir);
  assert.equal(fixDisabled.status, 0, fixDisabled.stdout + fixDisabled.stderr);
  assert.equal(json(box.path(RUNTIME_SNAPSHOT_FILE)).overridesHash, null);
  assert.ok(!read(skillPath).includes('gpt-7-nova'));
});

test('cross-hosted overrides never pollute native model lookup, and existing roster overrides update/exclude ladders', () => {
  const crossOnly = {
    models: [
      { provider: 'antigravity', model: 'claude-sonnet-5-5', pool: 'third-party-claude', crossHosted: true, bands: { builderA: 0 } },
    ],
  };
  assert.equal(isOverflow('claude:claude-sonnet-5-5', crossOnly), false);
  assert.equal(isOverflow('claude-sonnet-5-5', crossOnly), false);
  assert.equal(bandOf('claude:claude-sonnet-5-5', 'builderA', crossOnly), 2);
  assert.equal(bandOf('claude-sonnet-5-5', 'builderA', crossOnly), 2);
  assert.equal(isOverflow('antigravity:claude-sonnet-5-5', crossOnly), true);
  assert.equal(bandOf('antigravity:claude-sonnet-5-5', 'builderA', crossOnly), 0);

  const rosterTweak = {
    models: [
      { provider: 'codex', model: 'gpt-6.2-sol', bands: { triage: null, auditor: 3 }, effort: { builder: 'high' } },
    ],
  };
  const tweaked = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { overrides: rosterTweak });
  assert.ok(!tweaked.ladders.tier1.some((ref) => ref.includes('gpt-6.2-sol')), 'null band removes existing model from tier1');
  assert.ok(tweaked.ladders.builderA.includes('gpt-6.2-sol@high'), 'updated effort applied to existing model');
  assert.ok(!tweaked.ladders.builderA.includes('gpt-6.2-sol'), 'stale un-annotated entry removed');
  assert.equal(effortOf('Gemini 4 Neon', 'builderA'), 'high');

  // Regression: overriding bands/effort on a scarce or cross-hosted model without repeating pool/scarceQuota/family/version
  // preserves its built-in/existing scarce pool, overflow status, family, and version.
  const scarceOverride = {
    models: [
      { provider: 'claude', model: 'claude-fable-5-2', bands: { tester: 1 } },
      { provider: 'antigravity', model: 'claude-opus-5-5', crossHosted: true, bands: { auditor: 2 } },
    ],
  };
  const preserved = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { overrides: scarceOverride });
  const fable = preserved.models.find((m) => m.provider === 'claude' && m.model === 'claude-fable-5-2');
  assert.equal(fable.pool, 'fable');
  assert.equal(fable.scarceQuota, true);
  assert.equal(fable.family, 'claude-fable');
  assert.equal(fable.version, '5.2');
  assert.equal(isOverflow('claude:claude-fable-5-2', scarceOverride), true);
  const crossOpus = preserved.models.find((m) => m.provider === 'antigravity' && m.model === 'claude-opus-5-5');
  assert.equal(crossOpus.pool, 'third-party-claude');
  assert.equal(crossOpus.scarceQuota, true);
  assert.equal(isOverflow('antigravity:claude-opus-5-5', scarceOverride), true);
  assert.ok(preserved.ladders.builderA.indexOf('claude-opus-5-5') < preserved.ladders.builderA.indexOf('claude-fable-5-2@high'));

  // Regression: overriding an auditor in dualAudit to null backfills dualAudit cross-provider from auditorA.
  const dropAuditor = {
    models: [{ provider: 'claude', model: 'claude-opus-5-5', bands: { auditor: null } }],
  };
  const backfilled = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }), { overrides: dropAuditor });
  assert.equal(backfilled.ladders.dualAudit.length, 2);
  assert.ok(!backfilled.ladders.dualAudit.some((ref) => ref.includes('claude-opus-5-5')));

  // Regression: drift-promoted non-built-in scarce model in config.models keeps scarce/overflow placement in ladders
  // when catalog.overrides.json only overrides bands/effort without repeating pool/scarceQuota.
  const driftBase = toConfig(resolveTiers({ claude: 'max', codex: 'pro-200', antigravity: 'pro' }));
  driftBase.models.push({ provider: 'claude', model: 'claude-fable-5-3', pool: 'fable', scarceQuota: true, family: 'claude-fable', version: '5.3' });
  driftBase.allowlist.Claude.push('claude-fable-5-3');
  const driftOverride = {
    models: [{ provider: 'claude', model: 'claude-fable-5-3', bands: { builderA: 3 }, effort: { builder: 'high' } }],
  };
  const driftMerged = completeConfig(driftBase, driftOverride);
  assert.ok(!driftMerged.ladders.tier1.some((ref) => ref.includes('claude-fable-5-3')), 'scarce drift model excluded from tier1');
  assert.ok(driftMerged.ladders.builderA.includes('claude-fable-5-3@high'));
  assert.ok(
    driftMerged.ladders.builderA.indexOf('claude-opus-5-5') < driftMerged.ladders.builderA.indexOf('claude-fable-5-3@high'),
    'scarce drift model remains after standard-pool models in builderA',
  );
});

test('loadConfig warns on a rejected file and keeps only its retired models', (t) => {
  const { config, stderr } = load(t, { schemaVersion: 3 }, { retiredModels: ['old-1'], aliases: { a: 'a' } });
  assert.deepEqual(config.retiredModels, [...RETIRED_MODELS, 'old-1']);
  assert.equal(config.modelIds, undefined);
  assert.match(stderr, /ignoring catalog\.overrides\.json \(alias cycle\)/);
});

test('loadConfig ignores overrides when disabled or below v3', (t) => {
  for (const raw of [{ schemaVersion: 3, catalogOverrides: false }, { schemaVersion: 2 }, {}]) {
    const { config } = load(t, raw, VALID);
    assert.deepEqual(config.retiredModels, [...RETIRED_MODELS], JSON.stringify(raw));
    assert.equal(config.modelIds, undefined);
  }
});
