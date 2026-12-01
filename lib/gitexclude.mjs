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
  // Exit 1 is "not ignored"; --no-index keeps a tracked file from looking unignored forever.
  if (found?.status !== 0 || ask('check-ignore', '--quiet', '--no-index', probe)?.status !== 1) return [];
  const [prefix, excludePath] = found.stdout.split(/\r?\n/);
  const file = path.resolve(cwd, excludePath);
  const line = `/${prefix.replace(/[*?[\]\\]/g, '\\$&')}${glob}`;
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  // A .gitignore negation outranks info/exclude; never append the same line twice.
  if (current.split(/\r?\n/).includes(line)) return [];
  if (apply) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
  }
  return [`git exclude ${line}`];
}
