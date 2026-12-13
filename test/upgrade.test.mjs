import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { RETIRED_MODELS } from '../hooks/_shared.mjs';
import { install, syncConfig, uninstall, upgrade } from '../lib/install.mjs';
import { CliError } from '../lib/paths.mjs';
import { resolveTiers } from '../lib/plans.mjs';
import { summaryTable } from '../lib/prompt.mjs';
import { RULES, RULES_FILE } from '../lib/ref.mjs';
import { json, read, sandbox, tree, write } from './helpers.mjs';

const CONFIG = 'auto-build.config.json';
const AVAILABILITY = 'auto-build-availability.json';
const SNAPSHOT = 'auto-build-runtime.json';
const SKILL = ['skills', 'auto-build', 'SKILL.md'];
const run = (target, options) => {
  const lines = [];
  // In-process, "auto" skill targets would resolve under the real home directory.
  install(target, { skillTargets: 'none', ...options }, (line) => lines.push(line));
  return lines.join('\n');
};
const quiet = { log: () => {} };
const tiers = { claudeTier: 'max', codexTier: 'pro-200', antigravityTier: 'pro' };

test('tier options write a v3 config and touch parent settings only when --parent is explicitly passed', (t) => {
  const box = sandbox(t);
  const output = run(box.target, tiers);
  const config = json(box.path(CONFIG));
  assert.equal(config.schemaVersion, 3);
  assert.deepEqual(config.subscriptions, { claude: 'max', codex: 'pro-200', antigravity: 'pro' });
  assert.match(output, /provider +\| tier/);
  // Without --parent, settings.json model/effortLevel are NOT modified unasked.
  const initialSettings = json(box.path('settings.json'));
  assert.equal(initialSettings.model, undefined);
  assert.equal(initialSettings.effortLevel, undefined);

  // Passing --parent writes model/effortLevel to settings.json and records ownership.
  run(box.target, { ...tiers, parent: 'opus' });
  const settings = json(box.path('settings.json'));
  assert.equal(settings.model, 'claude-opus-5-5');
  assert.equal(settings.effortLevel, 'medium');
  assert.ok(json(box.path('t3-auto-build.manifest.json')).env.settings.model);

  // A plain re-run without --parent keeps the config, its edits AND preserves existing parent settings (never undoes them).
  write(box.path(CONFIG), { ...config, ladders: { ...config.ladders, tier1: ['gpt-6-luna'] } });
  run(box.target, {});
  assert.deepEqual(json(box.path(CONFIG)).ladders.tier1, ['gpt-6-luna']);
  assert.equal(json(box.path('settings.json')).model, 'claude-opus-5-5');
  assert.equal(json(box.path('settings.json')).effortLevel, 'medium');
  run(box.target, { subscriptions: config.subscriptions, parent: 'sonnet' });
  assert.deepEqual(json(box.path(CONFIG)).ladders.tier1, ['gpt-6-luna']);
  assert.equal(json(box.path('settings.json')).model, 'claude-sonnet-5-5');

  // Flags beat prompt answers, which beat the existing config; a rebuild without --parent preserves settings.json.
  run(box.target, { codexTier: 'plus', subscriptions: { codex: 'pro-100', antigravity: 'free' } });
  assert.deepEqual(json(box.path(CONFIG)).subscriptions, { claude: 'max', codex: 'plus', antigravity: 'free' });
  assert.equal(json(box.path(CONFIG)).parent.model, 'sonnet');
  assert.equal(json(box.path('settings.json')).model, 'claude-sonnet-5-5');
  assert.ok(fs.existsSync(box.path(`${CONFIG}.bak`)));

  uninstall(box.target, () => {});
  assert.equal(json(box.path('settings.json')).model, undefined);
});

test('a user-set settings model is preserved', (t) => {
  const box = sandbox(t);
  write(box.path('settings.json'), { model: 'my-model' });
  run(box.target, { ...tiers, parent: 'opus' });
  assert.equal(json(box.path('settings.json')).model, 'my-model');
  assert.equal(json(box.path('settings.json')).effortLevel, 'medium');
});

test('tiers without a CLI or without usage credits warn and add no models', (t) => {
  const box = sandbox(t);
  const free = run(box.target, { claudeTier: 'free', codexTier: 'plus' });
  assert.match(free, /warning: claude free: Claude Code requires Pro/);
  const go = path.join(box.home, 'go');
  assert.doesNotMatch(run(go, { claudeTier: 'pro', codexTier: 'go' }), /warning: codex/);
  assert.deepEqual(json(path.join(go, CONFIG)).allowlist.Codex, ['gpt-6-luna']);
  const api = path.join(box.home, 'api');
  assert.match(run(api, { claudeTier: 'pro', codexTier: 'api' }), /--allow-usage-credits/);
  assert.deepEqual(json(path.join(api, CONFIG)).allowlist.Codex, []);
});

test('unusable tier selections are CliErrors that write nothing', (t) => {
  const box = sandbox(t);
  for (const options of [
    { claudeTier: 'pro', parent: 'fable' }, { claudeTier: 'nope' }, { claudeTier: 'free' }, { parent: 'opus' },
  ]) {
    assert.throws(() => run(box.target, options), CliError, JSON.stringify(options));
  }
  assert.ok(!fs.existsSync(box.target));
});

test('upgrade converts a v1 config once, with a backup and a re-rendered skill', (t) => {
  const box = sandbox(t);
  run(box.target, {});
  const config = json(box.path(CONFIG));
  config.bannedModels = ['Argon', 'Fable/Mythos', 'Foo'];
  config.modelIds = { 'Claude Opus 5.5': 'opus-id' };
  config.tiers = { claude: { plan: 'max' } };
  config.ladders.builderA = ['gpt-5.6-luna', 'Claude Sonnet 5.5@high'];
  write(box.path(CONFIG), config);
  const original = read(box.path(CONFIG));
  const skill = read(box.path(...SKILL));

  const result = upgrade(box.target, quiet);
  assert.equal(result.upgraded, true);
  assert.equal(result.backup, box.path(`${CONFIG}.bak`));
  assert.equal(read(result.backup), original);
  const next = json(box.path(CONFIG));
  assert.equal(next.schemaVersion, 3);
  assert.deepEqual(next.subscriptions, { claude: 'pro', codex: 'plus', antigravity: 'plus' });
  assert.deepEqual(next.userBannedModels, ['Foo']);
  assert.deepEqual(next.bannedModels, ['Foo']);
  assert.deepEqual(next.modelIds, config.modelIds);
  assert.equal(next.tiers, undefined);
  assert.equal(next.ladders.builderA[1], 'claude-sonnet-5-5@high');
  assert.ok(!next.ladders.builderA.includes('gpt-5.6-luna'));
  assert.notEqual(read(box.path(...SKILL)), skill);
  assert.match(read(box.path(...SKILL)), /claude-sonnet-5-5/);
  assert.equal(json(box.path('settings.json')).model, undefined);

  const after = tree(box.target);
  assert.equal(upgrade(box.target, quiet).upgraded, false);
  assert.deepEqual(tree(box.target), after);
});

test('upgrade installs the rules file an older install does not have', (t) => {
  const box = sandbox(t);
  run(box.target, {});
  const manifestPath = box.path('t3-auto-build.manifest.json');
  const manifest = json(manifestPath);
  delete manifest.files[RULES_FILE];
  write(manifestPath, manifest);
  fs.rmSync(box.path(RULES_FILE));

  assert.equal(upgrade(box.target, quiet).upgraded, true);
  assert.equal(read(box.path(RULES_FILE)), `${RULES}
`);
  assert.ok(Object.hasOwn(json(manifestPath).files, RULES_FILE));
});

test('upgrade on a v3 install only adds a missing rules file', (t) => {
  const box = sandbox(t);
  install(box.target, { skillTargets: 'none', claudeTier: 'pro' }, () => {});
  const manifestPath = box.path('t3-auto-build.manifest.json');
  const manifest = json(manifestPath);
  delete manifest.files[RULES_FILE];
  write(manifestPath, manifest);
  fs.rmSync(box.path(RULES_FILE));
  const config = read(box.path(CONFIG));

  assert.equal(upgrade(box.target, quiet).upgraded, false);
  assert.equal(read(box.path(RULES_FILE)), `${RULES}
`);
  assert.ok(Object.hasOwn(json(manifestPath).files, RULES_FILE));
  assert.equal(read(box.path(CONFIG)), config);
  const after = tree(box.target);
  upgrade(box.target, quiet);
  assert.deepEqual(tree(box.target), after);
});

test('syncConfig installs the rules file the re-rendered skill points to', async (t) => {
  const box = sandbox(t);
  run(box.target, {});
  const manifestPath = box.path('t3-auto-build.manifest.json');
  const manifest = json(manifestPath);
  delete manifest.files[RULES_FILE];
  write(manifestPath, manifest);
  fs.rmSync(box.path(RULES_FILE));

  await syncConfig(box.target, json(box.path(CONFIG)), quiet);
  assert.equal(read(box.path(RULES_FILE)), `${RULES}
`);
  assert.ok(Object.hasOwn(json(manifestPath).files, RULES_FILE));
});

test('upgrade keeps hand-edited managed files and refuses configs it cannot read', (t) => {
  const box = sandbox(t);
  assert.throws(() => upgrade(box.target, quiet), /nothing to upgrade/);
  run(box.target, {});
  write(box.path(...SKILL), 'mine');
  upgrade(box.target, quiet);
  assert.equal(read(box.path(...SKILL)), 'mine');
  for (const text of ['{ bad', '[]', '{"schemaVersion":4}']) {
    write(box.path(CONFIG), text);
    const before = tree(box.target);
    assert.throws(() => upgrade(box.target, quiet), CliError, text);
    assert.deepEqual(tree(box.target), before);
  }
});

/** A v2 install: today's config minus the v3 keys, plus settings the upgrade must keep. */
function asV2(box) {
  const { telemetry, preflight, ...rest } = json(box.path(CONFIG));
  const config = { ...rest, schemaVersion: 2, retiredModels: ['old-1'], customSetting: { keep: true } };
  config.ladders = { ...config.ladders, tier1: ['gpt-6-luna'] };
  write(box.path(CONFIG), config);
  return config;
}

test('upgrade moves a v2 config to v3, keeping every setting', (t) => {
  const box = sandbox(t);
  run(box.target, tiers);
  const old = asV2(box);
  const original = read(box.path(CONFIG));

  const result = upgrade(box.target, quiet);
  assert.equal(result.upgraded, true);
  assert.equal(read(result.backup), original);
  const next = json(box.path(CONFIG));
  assert.deepEqual(next, { ...old, schemaVersion: 3, retiredModels: ['old-1', ...RETIRED_MODELS] });
  assert.equal(json(box.path(SNAPSHOT)).schemaVersion, 3);

  const after = tree(box.target);
  assert.equal(upgrade(box.target, quiet).upgraded, false);
  assert.deepEqual(tree(box.target), after);
});

for (const from of [1, 2]) {
  test(`a failed write during a v${from} upgrade restores every file`, (t) => {
    const box = sandbox(t);
    run(box.target, from === 1 ? {} : tiers);
    if (from === 2) asV2(box); // the changed ladder makes SKILL.md due for a rewrite
    else assert.equal(json(box.path(CONFIG)).schemaVersion, undefined);
    fs.rmSync(box.path(SNAPSHOT), { force: true });
    const before = tree(box.target);
    const rename = fs.renameSync;
    let failed = 0;
    t.mock.method(fs, 'renameSync', (source, destination) => {
      // SKILL.md is written after the config and the snapshot, so both must be undone.
      if (path.basename(destination) === 'SKILL.md' && failed++ === 0) throw new Error('disk full');
      return rename(source, destination);
    });
    assert.throws(() => upgrade(box.target, quiet), (error) => error instanceof CliError
      && /upgrade failed \(disk full\); no changes were kept/.test(error.message));
    assert.equal(failed, 1);
    assert.deepEqual(tree(box.target), before);
  });
}

test('uninstall removes the availability cache and nothing outside the target', (t) => {
  const box = sandbox(t);
  run(box.target, {});
  write(box.path(AVAILABILITY), '{}');
  write(path.join(box.home, AVAILABILITY), 'outside');
  uninstall(box.target, () => {});
  assert.ok(!fs.existsSync(box.path(AVAILABILITY)));
  assert.equal(read(path.join(box.home, AVAILABILITY)), 'outside');
});

test('summaryTable has a row per provider, the parent and the warnings', () => {
  const text = summaryTable(resolveTiers({ claude: 'max', codex: 'api' }));
  for (const provider of ['claude', 'codex', 'antigravity']) assert.match(text, new RegExp(`^${provider} +\\|`, 'm'));
  assert.match(text, /^parent: opus \(medium\)$/m);
  assert.match(text, /^warning: codex api:/m);
  assert.doesNotMatch(text, /antigravity none:/);
});

test('--reset-ladders rebuilds the roster after a backup and keeps user settings', (t) => {
  const box = sandbox(t);
  run(box.target, tiers);
  const current = json(box.path(CONFIG));
  const edited = {
    ...current,
    ladders: { ...current.ladders, builderA: ['gpt-6-luna', 'claude-sonnet-5-5'] },
    catalogOverrides: false,
    retiredModels: [...current.retiredModels, 'gpt-5.6-luna'],
    telemetry: { enabled: false },
  };
  write(box.path(CONFIG), edited);
  // Plain and same-tier re-runs keep the edits.
  run(box.target, {});
  run(box.target, tiers);
  assert.deepEqual(json(box.path(CONFIG)).ladders.builderA, ['gpt-6-luna', 'claude-sonnet-5-5']);

  const output = run(box.target, { resetLadders: true });
  const next = json(box.path(CONFIG));
  assert.deepEqual(next.ladders, current.ladders);
  assert.equal(next.catalogOverrides, false);
  assert.ok(next.retiredModels.includes('gpt-5.6-luna'));
  assert.deepEqual(next.telemetry, { enabled: false });
  assert.match(output, /backed up: /);
});

test('--reset-ladders refuses a config older than v3 or without tiers', (t) => {
  const box = sandbox(t);
  write(box.path(CONFIG), { schemaVersion: 2, subscriptions: { claude: 'pro' } });
  assert.throws(() => run(box.target, { resetLadders: true }), /--reset-ladders needs a v3 config/);
  write(box.path(CONFIG), { schemaVersion: 3 });
  assert.throws(() => run(box.target, { resetLadders: true }), /--reset-ladders needs a v3 config with saved tiers/);
});

test('enabling usage credits clears the plan restrictions it lifts', (t) => {
  const box = sandbox(t);
  run(box.target, { claudeTier: 'pro', codexTier: 'api' });
  assert.ok(json(box.path(CONFIG)).planRestrictedModels.some((ref) => ref.startsWith('codex:')));
  run(box.target, { allowUsageCredits: true });
  assert.deepEqual(json(box.path(CONFIG)).planRestrictedModels, []);
});
