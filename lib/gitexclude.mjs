import fs from 'node:fs';
import path from 'node:path';
import { run, which } from '../hooks/_shared.mjs';

/** The per-project run files the skill writes under .claude; one glob line keeps all of them out of git. */
export const RUN_FILES_GLOB = '.claude/auto-build-*';

/**
 * Appends `/<prefix><glob>` to .git/info/exclude when cwd is in a work tree and `probe` is not ignored yet.
 * With apply false it only reports. Returns what it did or would do.
 */
export function repairExclude(cwd, apply, probe = '.claude/auto-build-state.json', glob = probe) {
  const git = which('git');
  if (!git) return [];
  const ask = (...args) => run(git, ['-C', cwd, ...args], { encoding: 'utf8', timeout: 10_000 });
  const found = ask('rev-parse', '--show-prefix', '--git-path', 'info/exclude');
  if (found?.status !== 0) return [];
  // Exit 1 is "not ignored"; --no-index keeps a tracked file from looking unignored forever.
  const probeNotIgnored = ask('check-ignore', '--quiet', '--no-index', probe)?.status === 1;
  const policyStillIgnored = glob === RUN_FILES_GLOB
    && ask('check-ignore', '--quiet', '--no-index', '.claude/auto-build-policy.json')?.status === 0;
  if (!probeNotIgnored && !policyStillIgnored) return [];
  const [prefix, excludePath] = found.stdout.split(/\r?\n/);
  const file = path.resolve(cwd, excludePath);
  const escapedPrefix = prefix.replace(/[*?[\]\\]/g, '\\$&');
  const line = `/${escapedPrefix}${glob}`;
  const extra = glob === RUN_FILES_GLOB ? [`!/${escapedPrefix}.claude/auto-build-policy.json`] : [];
  const desired = [line, ...extra];
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const existing = new Set(current.split(/\r?\n/));
  const missing = desired.filter((entry) => !existing.has(entry));
  // A .gitignore negation outranks info/exclude; never append the same line twice.
  if (!missing.length) return [];
  if (apply) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  }
  return [`git exclude ${line}`];
}
