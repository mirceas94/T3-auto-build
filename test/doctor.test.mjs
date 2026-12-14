import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandbox, write, json } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

test('doctor warns for legacy v1 config and stale availability cache with upgrade hint', (t) => {
  const s = sandbox(t);
  const installed = s.cli('init', '--yes');
  assert.equal(installed.status, 0, installed.stderr);
  const config = json(s.path('auto-build.config.json'));
  delete config.schemaVersion;
  delete config.subscriptions;
  delete config.models;
  delete config.parent;
  delete config.allowFastModes;
  delete config.allowUsageCredits;
  delete config.verifiedOrg;
  delete config.retiredModels;
  delete config.planRestrictedModels;
  delete config.userBannedModels;
  delete config.maxParallelBuilders;
  write(s.path('auto-build.config.json'), config);
  write(s.path('auto-build-availability.json'), {
    schemaVersion: 1, checkedAt: new Date(Date.now() - 48 * 60 * 60_000).toISOString(), ttlMs: 1,
    binaries: {}, models: {}, discoveredNew: [], missingConfigured: [],
  });
  const result = s.cli('doctor');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /legacy v1 config — run `t3-auto-build upgrade`/);
  assert.match(result.stdout, /auto-build-availability\.json is stale/);
});

test('doctor warns when a tier has no installed CLI binary', (t) => {
  const s = sandbox(t);
  const installed = s.cli('init', '--yes', '--claude-tier', 'pro');
  assert.equal(installed.status, 0, installed.stderr);
  const result = spawnSync(process.execPath, [CLI, 'doctor', '--target', s.target], {
    cwd: s.dir, env: { ...s.env, PATH: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /claude tier pro is configured but its CLI binary is missing/);
  assert.doesNotMatch(result.stdout, /codex tier none/);
  assert.doesNotMatch(result.stdout, /antigravity tier none/);
});

test('doctor finds the Antigravity CLI under its agy name', (t) => {
  const s = sandbox(t);
  const installed = s.cli('init', '--yes', '--antigravity-tier', 'pro');
  assert.equal(installed.status, 0, installed.stderr);
  const bin = path.join(s.dir, 'agy bin');
  write(path.join(bin, 'agy'), '#!/bin/sh\n');
  fs.chmodSync(path.join(bin, 'agy'), 0o755);
  write(path.join(bin, 'agy.cmd'), '@exit /b 0\r\n');
  const doctor = (PATH) => spawnSync(process.execPath, [CLI, 'doctor', '--target', s.target], {
    cwd: s.dir, env: { ...s.env, PATH }, encoding: 'utf8',
  });
  const missing = /antigravity tier pro is configured but its CLI binary is missing/;
  assert.match(doctor('').stdout, missing);
  const found = doctor(bin);
  assert.equal(found.status, 0, found.stderr);
  assert.doesNotMatch(found.stdout, missing);
});

test('doctor handles invalid checkedAt, non-object cooldown JSON, and non-file managed paths cleanly', (t) => {
  const s = sandbox(t);
  assert.equal(s.cli('init', '--yes', '--claude-tier', 'pro').status, 0);
  write(s.path('auto-build-availability.json'), {
    schemaVersion: 1, checkedAt: 'not-a-date', ttlMs: 3_600_000, models: {},
  });
  write(s.path('auto-build-cooldowns.json'), '[]');
  const clean = s.cli('doctor');
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stdout, /NaNh/);
  assert.match(clean.stdout, /auto-build-cooldowns\.json is not a JSON object/);

  // Replace a managed file with a directory: doctor should report fail, not crash with EISDIR.
  const claudeMd = s.path('CLAUDE.md');
  fs.rmSync(claudeMd);
  fs.mkdirSync(claudeMd);
  const broken = s.cli('doctor');
  assert.equal(broken.status, 1);
  assert.doesNotMatch(broken.stderr, /unexpected error/);
  assert.match(broken.stdout, /fail.*not a regular file: CLAUDE\.md/);
});

test('doctor flags symlinked availability and cooldown state files instead of following them', (t) => {
  const s = sandbox(t);
  assert.equal(s.cli('init', '--yes', '--claude-tier', 'pro').status, 0);
  const outside = path.join(s.dir, 'outside');
  fs.mkdirSync(outside);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outside, s.path('auto-build-availability.json'), linkType);
  fs.symlinkSync(outside, s.path('auto-build-cooldowns.json'), linkType);
  const res = s.cli('doctor');
  assert.equal(res.status, 1);
  assert.match(res.stdout, /fail.*unsafe path or symlink: auto-build-availability\.json/);
  assert.match(res.stdout, /fail.*unsafe path or symlink: auto-build-cooldowns\.json/);
});

test('doctor reports unobserved vs observed guard heartbeat and version-gated PreSkillShellCommand', (t) => {
  const s = sandbox(t);
  assert.equal(s.cli('init', '--yes', '--claude-tier', 'pro').status, 0);

  // Fresh install before any hook has fired warns that PreToolUse has not been observed yet.
  const before = s.cli('doctor');
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /warn.*PreToolUse guard is wired but has not been observed firing yet/);

  // Firing the hook once records the heartbeat, turning doctor output to ok.
  assert.equal(s.hook('pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'echo ok' } }).status, 0);
  const after = s.cli('doctor');
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /ok\s+PreToolUse guard observed/);

  // Mock Claude 2.1.346 on PATH: doctor warns until init wires PreSkillShellCommand, then reports ok.
  const bin = path.join(s.dir, 'claude-bin');
  write(path.join(bin, 'claude'), '#!/bin/sh\necho "2.1.346 (Claude Code)"\n');
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  write(path.join(bin, 'claude.cmd'), '@echo 2.1.346 (Claude Code)\r\n');
  const envWithModernClaude = { ...s.env, PATH: `${bin}${path.delimiter}${s.env.PATH}` };

  const docMissing = spawnSync(process.execPath, [CLI, 'doctor', '--target', s.target], {
    cwd: s.dir, env: envWithModernClaude, encoding: 'utf8',
  });
  assert.equal(docMissing.status, 0, docMissing.stderr);
  assert.match(docMissing.stdout, /warn.*does not wire pre-tool-use\.mjs on PreSkillShellCommand/);

  const reInit = spawnSync(process.execPath, [CLI, 'init', '--yes', '--target', s.target], {
    cwd: s.dir, env: envWithModernClaude, encoding: 'utf8',
  });
  assert.equal(reInit.status, 0, reInit.stderr);
  const docWired = spawnSync(process.execPath, [CLI, 'doctor', '--target', s.target], {
    cwd: s.dir, env: envWithModernClaude, encoding: 'utf8',
  });
  assert.equal(docWired.status, 0, docWired.stderr);
  assert.match(docWired.stdout, /ok\s+PreSkillShellCommand wired/);
});
