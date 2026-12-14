// PreToolUse guardrails. Exit 2 blocks the tool call; every blocked path writes its reason to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { isLocked, readCooldowns } from './_quota.mjs';
import {
  AVAILABILITY_FILE, COOLDOWN_FILE, GUARD_LOG_FILE, GUARD_SEEN_FILE, MAX_PAYLOAD_BYTES, canonicalProvider,
  configDirOf, effectiveAllowlist, fastModeRequested, isBanned, isObject, isPlanRestricted, isSupportedSchema,
  loadConfig, matchRetired, modelKeys, normalizeModel, payloadProblem, prop, readAvailability, readPayload,
  resolveTarget, restrictedBy, retryBusy, str, warn, withFileLock, writeFileAtomic,
} from './_shared.mjs';

// (?=\n?$) mirrors .NET's "$", which also matches before a trailing newline.
const REAL_ENV_RE = /(^|[\\/]|^[a-z]:)\.env((?=\n?$)|\.)/i;
const SAFE_ENV_TEMPLATE_RE = /(^|[\\/]|^[a-z]:)\.env\.(?:example|sample|template|defaults|dist)(?=\n?$)/i;
const OTHER_SECRET_PATHS = [/\.(pem|key|p12|pfx)(?=\n?$)/i, /id_rsa|id_ed25519/i];
const SUPPRESSION_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|s?css)(?=\n?$)/i;
const SUPPRESSION_MARKUP_EXT_RE = /\.(?:vue|svelte)(?=\n?$)/i;
const SUPPRESSION_DIRECTIVE_RE = /(?:^|[\s*!/-])(?:eslint-disable(?:-next-line|-line)?|biome-ignore(?:-all|-start|-end)?|@ts-(?:ignore|expect-error|nocheck))(?=$|[\s:,;*/-])/gi;
const MAX_EXISTING_READ_BYTES = 2 * 1024 * 1024;

const SCAN_LIMIT = 5e7;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** Removes an NTFS alternate data stream suffix (":stream" / "::$DATA") from the basename without breaking drive letters. */
function stripNtfsStream(file) {
  const match = file.match(/^(.*[/\\]|[a-z]:)([\s\S]*)$/i);
  const prefix = match ? match[1] : '';
  const base = match ? match[2] : file;
  return prefix + base.replace(/:[^\r\n]*/, '');
}

/** True when `candidate` names a real `.env` / `.env.*` file (excluding safe committed templates). */
function isRealEnvPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const cleaned = raw.trim().replace(/^["']|["']$/g, '');
  const stripped = stripNtfsStream(cleaned);
  const candidates = stripped === cleaned ? [cleaned] : [cleaned, stripped];
  return candidates.some((candidate) => REAL_ENV_RE.test(candidate) && !SAFE_ENV_TEMPLATE_RE.test(candidate));
}

/** True when `file` targets any secret/credential file (real `.env`, keys, certs, SSH keys). */
function isSecretFilePath(file) {
  const stripped = stripNtfsStream(file);
  const candidates = stripped === file ? [file] : [file, stripped];
  return candidates.some((candidate) =>
    (REAL_ENV_RE.test(candidate) && !SAFE_ENV_TEMPLATE_RE.test(candidate))
    || OTHER_SECRET_PATHS.some((pattern) => pattern.test(candidate)));
}

/** True when `raw` writes into `.git/` (except `.git/info/exclude`) or `~/.gitconfig` / `.config/git/config`. */
function isGitInternalOrConfigPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const cleaned = stripNtfsStream(raw.trim().replace(/^["']|["']$/g, '')).replace(/[\r\n]+$/, '');
  if (!cleaned) return false;
  const slash = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!slash) return false;
  // Preserve leading drive/home/env prefix while normalizing dot segments in the path body.
  const prefixMatch = slash.match(/^([a-z]:|~|\$\{?(?:env:)?(?:home|userprofile)\}?|%(?:home|userprofile)%)/i);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const body = prefix ? slash.slice(prefix.length) : slash;
  const normBody = body ? path.posix.normalize(body) : '';
  const normFull = `${prefix}${normBody}`.replace(/\/+$/, '');
  const forms = [slash, normFull];
  if (forms.some((f) => /(?:^|\/)\.gitconfig$/i.test(f) || /(?:^|\/)\.config\/git\/config$/i.test(f))) {
    return true;
  }
  const touchesGitDir = forms.some((f) => /(?:^|\/)\.git(?:$|\/)/i.test(f));
  if (!touchesGitDir) return false;
  const isAllowedExclude = /(?:^|\/)\.git\/info\/exclude$/i.test(slash)
    && /(?:^|\/)\.git\/info\/exclude$/i.test(normFull)
    && !slash.split('/').includes('..');
  return !isAllowedExclude;
}

/**
 * Counts lint/type suppression directives inside comments (`//`, `/*...*\/`, and `<!--...-->` for Vue/Svelte)
 * in linear O(n) time while skipping string literals, template literals, and regex literals.
 */
function countSuppressions(text, isMarkup = false) {
  if (typeof text !== 'string' || !text) return 0;
  let count = 0;
  const addFromComment = (body) => {
    const matches = body.match(SUPPRESSION_DIRECTIVE_RE);
    if (matches) count += matches.length;
  };
  const n = text.length;
  let i = 0;
  let prevNonSpace = '';
  const tplBraces = [];
  const regexAllowedAfter = (ch, beforeIdx) => {
    if (!ch) return true;
    // Never treat `<` (JSX closing tag `</div>`) as starting a regex literal.
    if ('([,=:[!&|?;{~^%'.includes(ch)) return true;
    if (ch === '+' || ch === '-') {
      // Postfix `a++ / b` and `a-- / b` divide rather than start a regex literal.
      const prefix = text.slice(Math.max(0, beforeIdx - 12), beforeIdx).trimEnd();
      return !/(?:\+\+|--)$/.test(prefix);
    }
    const prefix = text.slice(Math.max(0, beforeIdx - 12), beforeIdx).trimEnd();
    return /(?:^|[^\w$])(?:return|case|throw|in|of|typeof|void|delete|yield|await|else|do)$/.test(prefix);
  };
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      const start = i + 2;
      const nl = text.indexOf('\n', start);
      const end = nl < 0 ? n : nl;
      addFromComment(text.slice(start, end));
      i = nl < 0 ? n : nl + 1;
      prevNonSpace = '';
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i + 2;
      const close = text.indexOf('*/', start);
      const end = close < 0 ? n : close;
      addFromComment(text.slice(start, end));
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (isMarkup && ch === '<' && text.startsWith('<!--', i)) {
      const start = i + 4;
      const close = text.indexOf('-->', start);
      const end = close < 0 ? n : close;
      addFromComment(text.slice(start, end));
      i = close < 0 ? n : close + 3;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < n && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < n) i += 2;
        else if (text[i] === q) { i += 1; break; }
        else i += 1;
      }
      prevNonSpace = q;
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) i += 2;
        else if (text[i] === '$' && text[i + 1] === '{') {
          tplBraces.push(1);
          i += 2;
          prevNonSpace = '{';
          break;
        } else if (text[i] === '`') {
          i += 1;
          prevNonSpace = '`';
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (tplBraces.length) {
      if (ch === '{') {
        tplBraces[tplBraces.length - 1] += 1;
        prevNonSpace = '{';
        i += 1;
        continue;
      }
      if (ch === '}') {
        tplBraces[tplBraces.length - 1] -= 1;
        i += 1;
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          while (i < n) {
            if (text[i] === '\\' && i + 1 < n) i += 2;
            else if (text[i] === '$' && text[i + 1] === '{') {
              tplBraces.push(1);
              i += 2;
              prevNonSpace = '{';
              break;
            } else if (text[i] === '`') {
              i += 1;
              prevNonSpace = '`';
              break;
            } else {
              i += 1;
            }
          }
          continue;
        }
        prevNonSpace = '}';
        continue;
      }
    }
    if (ch === '/' && !isMarkup && regexAllowedAfter(prevNonSpace, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\' && j + 1 < n) { j += 2; continue; }
        if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) { closed = true; j += 1; break; }
        j += 1;
      }
      if (closed) {
        while (j < n && /[a-z]/i.test(text[j])) j += 1;
        i = j;
        prevNonSpace = '/';
        continue;
      }
    }
    if (!/\s/.test(ch)) prevNonSpace = ch;
    else if (ch === '\n') prevNonSpace = '';
    i += 1;
  }
  return count;
}

/** Reads an existing regular non-symlink file (capped at 2 MiB) for net-new suppression comparison on `Write`. */
function readExistingSource(file, cwd) {
  try {
    const resolved = path.isAbsolute(file) ? file : path.resolve(cwd || process.cwd(), file);
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_EXISTING_READ_BYTES) return '';
    return fs.readFileSync(resolved, 'utf8');
  } catch {
    return '';
  }
}

/** Blocks net-new lint/type suppressions on Edit/Write/MultiEdit of supported source files. */
function suppressionBlock(tool, input, file, cwd) {
  const stripped = stripNtfsStream(file);
  if (!SUPPRESSION_SOURCE_EXT_RE.test(stripped)) return null;
  const isMarkup = SUPPRESSION_MARKUP_EXT_RE.test(stripped);
  const lower = tool.toLowerCase();
  if (lower === 'edit') {
    const oldStr = str(prop(input, 'old_string') ?? prop(input, 'old_str'));
    const newStr = str(prop(input, 'new_string') ?? prop(input, 'new_str'));
    const replaceAll = prop(input, 'replace_all') === true;
    const existing = readExistingSource(stripped, cwd);
    if (existing && oldStr && existing.includes(oldStr)) {
      const simulated = replaceAll
        ? existing.replaceAll(oldStr, () => newStr)
        : existing.replace(oldStr, () => newStr);
      if (countSuppressions(simulated, isMarkup) > countSuppressions(existing, isMarkup)) {
        return `Blocked by safety hook: net-new lint/type suppression in '${file}' is prohibited.`;
      }
      return null;
    }
    const before = countSuppressions(oldStr, isMarkup);
    const after = countSuppressions(newStr, isMarkup);
    if (after > before) {
      return `Blocked by safety hook: net-new lint/type suppression in '${file}' is prohibited.`;
    }
    return null;
  }
  if (lower === 'multiedit') {
    const edits = prop(input, 'edits');
    if (!Array.isArray(edits)) return null;
    const existing = readExistingSource(stripped, cwd);
    if (existing) {
      let simulated = existing;
      let allMatched = true;
      for (const edit of edits) {
        if (!isObject(edit)) continue;
        const oldStr = str(prop(edit, 'old_string') ?? prop(edit, 'old_str'));
        const newStr = str(prop(edit, 'new_string') ?? prop(edit, 'new_str'));
        const replaceAll = prop(edit, 'replace_all') === true;
        if (!oldStr || !simulated.includes(oldStr)) { allMatched = false; break; }
        simulated = replaceAll
          ? simulated.replaceAll(oldStr, () => newStr)
          : simulated.replace(oldStr, () => newStr);
      }
      if (allMatched) {
        if (countSuppressions(simulated, isMarkup) > countSuppressions(existing, isMarkup)) {
          return `Blocked by safety hook: net-new lint/type suppression in '${file}' is prohibited.`;
        }
        return null;
      }
    }
    let delta = 0;
    for (const edit of edits) {
      if (!isObject(edit)) continue;
      const before = countSuppressions(str(prop(edit, 'old_string') ?? prop(edit, 'old_str')), isMarkup);
      const after = countSuppressions(str(prop(edit, 'new_string') ?? prop(edit, 'new_str')), isMarkup);
      delta += after - before;
    }
    if (delta > 0) {
      return `Blocked by safety hook: net-new lint/type suppression in '${file}' is prohibited.`;
    }
    return null;
  }
  if (lower === 'write') {
    const content = str(prop(input, 'content'));
    const after = countSuppressions(content, isMarkup);
    if (after === 0) return null;
    const before = countSuppressions(readExistingSource(stripped, cwd), isMarkup);
    if (after > before) {
      return `Blocked by safety hook: net-new lint/type suppression in '${file}' is prohibited.`;
    }
  }
  return null;
}

// Groups: redirection, command separator, word ($(...) stays in its word).
// The second pass ignores quotes, for a command inside bash -c "...".
const SHELL_TOKENS = [
  /(\d*(?:&>>?|>>?&?|<+))|(\\;|[\n;&|()`])|((?:"(?:\\.|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|\$\(|[^\s;&|<>()`"']|["'])+)/g,
  /(\d*(?:&>>?|>>?&?|<+))|(\\;|[\n;&|()`])|((?:\$\((?:[^()]|\([^()]*\))*\)|\$\(|[^\s;&|<>()`])+)/g,
];

/** True when `arg` contains a closed brace-expansion list like `{a,b}`. */
function hasBraceList(arg) {
  const stack = [];
  for (const ch of arg) {
    if (ch === '{') stack.push(false);
    else if (ch === ',' && stack.length) stack[stack.length - 1] = true;
    else if (ch === '}' && stack.length && stack.pop()) return true;
  }
  return false;
}

const WHOLE_VAR = /^(?:\$(?:(?:env:)?[a-z_]\w*|\d+|[@*]|\{[^}]+\})|%[a-z_]\w*%)$/i;

/** Absolute, home, drive-relative protected, substituted, brace list, bare variable, current/parent dir, "*", dot-file glob, or .git. */
function isProtectedTarget(arg) {
  const providerSplit = arg.indexOf('::');
  if (providerSplit >= 0 && isProtectedTarget(arg.slice(providerSplit + 2))) return true;
  if (/^[a-z]:/i.test(arg) && isProtectedTarget(arg.slice(2))) return true;
  if (/^(?:[/\\~]|[a-z]:(?:[\\/]|$)|\$\{?(?:env:)?(?:home|userprofile|systemdrive|systemroot|windir)(?!\w)|%(?:userprofile|systemdrive|systemroot|windir)%)|\$\(|`/i.test(arg)) return true;
  if (hasBraceList(arg)) return true;
  const relative = arg.replace(/\\/g, '/').replace(/^(\.\/+)+/, '').replace(/\/+$/, '');
  return ['', '.'].includes(relative) || WHOLE_VAR.test(relative) || /^\*+$/.test(relative)
    || /^\.[^/]*[*?[{]/.test(relative) || /(^|\/)(\.\.|\.git)($|\/)/i.test(relative);
}

const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
const GIT_PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const GIT_CHECKOUT_VALUE_OPTS = new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file', '-U', '--unified']);
const GIT_RESTORE_VALUE_OPTS = new Set(['--source', '--conflict', '--pathspec-from-file']);
const GIT_ADD_VALUE_OPTS = new Set(['--pathspec-from-file', '--chmod']);
const GIT_CONFIG_VALUE_OPTS = new Set(['-f', '--file', '--blob', '--default', '--type', '--value', '--comment']);
const GIT_CONFIG_READ_OPTS = new Set([
  '--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l',
  '--show-origin', '--show-scope', '--unset', '--unset-all', '--remove-section', '--rename-section', '-e', '--edit',
]);

/** True when `val` contains an unexpanded shell/env reference whose runtime value cannot be verified safe. */
const hasUnverifiedEnvRef = (val) => /(?:\$\{|\$[a-z_]|%[a-z_]\w*%|\$\(|`)/i.test(val);

/** True when a git config key+value enables external command execution or escapes hooks outside the repo. */
function isDangerousGitConfig(rawKey, rawValue, hasValue, { unknownValue = false } = {}) {
  if (!hasValue) return false;
  const key = String(rawKey ?? '').trim().toLowerCase();
  const val = String(rawValue ?? '').trim();
  if (!key) return false;
  const unverified = unknownValue || hasUnverifiedEnvRef(val);
  if (key === 'core.hookspath') {
    if (unverified) return true;
    if (!val) return false;
    if (/^(?:[/\\~]|[a-z]:|[$%])/i.test(val)) return true;
    return val.replace(/\\/g, '/').split('/').some((seg) => seg === '..');
  }
  if (key === 'core.fsmonitor' || key === 'diff.external') {
    if (unverified) return true;
    return !/^(?:|false|0|no|off)$/i.test(val);
  }
  if (key === 'core.sshcommand') return unverified || val !== '';
  if (/^filter\..+\.(?:clean|smudge|process)$/.test(key)) return unverified || val !== '';
  if (key.startsWith('alias.')) return unverified || val.startsWith('!');
  return false;
}

/** True when a pathspec targets the whole working tree (`.`, `./`, `:/`, `*`). */
function isBroadGitPathspec(arg) {
  const norm = arg.replace(/\\/g, '/').replace(/^(\.\/+)+/, '').replace(/\/+$/, '');
  return norm === '' || norm === '.' || norm === ':/' || norm === ':*' || norm === '*';
}

/** Extracts unquoted shell environment assignments (`VAR=val`, `env VAR=val`, `export VAR=val`, `$env:VAR = val`). */
function collectGitConfigEnvAssignments(command) {
  const assignments = [];
  const pushAssign = (name, rawVal) => {
    const key = String(name ?? '').trim().toUpperCase();
    if (!key.startsWith('GIT_CONFIG_')) return;
    assignments.push({ name: key, value: unquoteShellArg(String(rawVal ?? ''), false) });
  };
  const candidates = [command, ...extractShellRunnerPayloads(command)];
  for (const candidate of candidates) {
    const unfolded = candidate.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
    const pipelines = splitPipelines(lexSimpleShell(unfolded));
    for (const pipeline of pipelines) {
      for (const cmdTokens of pipeline) {
        const words = [];
        let redirected = false;
        for (const tok of cmdTokens) {
          if (tok.type === 'redir') { redirected = true; continue; }
          if (redirected) { redirected = false; continue; }
          if (tok.type === 'word') words.push(tok.text);
        }
        if (!words.length) continue;
        // PowerShell `$env:GIT_CONFIG_... = value` or `$env:GIT_CONFIG_...=value`.
        const psFirst = words[0].match(/^\$env:(GIT_CONFIG_[A-Z0-9_]+)(?:=(.*))?$/i);
        if (psFirst) {
          if (psFirst[2] !== undefined) pushAssign(psFirst[1], psFirst[2]);
          else if (words[1] === '=' && words[2] !== undefined) pushAssign(psFirst[1], words[2]);
          continue;
        }
        // POSIX leading env assignments (`VAR=val ... cmd`) and `env`/`export` builtins.
        let idx = 0;
        while (idx < words.length) {
          const w = words[idx];
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
            const eq = w.indexOf('=');
            pushAssign(w.slice(0, eq), w.slice(eq + 1));
            idx += 1;
            continue;
          }
          const cmd = normalizeCmdName(w);
          if (cmd === 'env' || cmd === 'export') {
            idx += 1;
            while (idx < words.length) {
              const next = words[idx];
              if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
                const eq = next.indexOf('=');
                pushAssign(next.slice(0, eq), next.slice(eq + 1));
                idx += 1;
              } else if (next.startsWith('-')) {
                idx += 1;
              } else {
                break;
              }
            }
            break;
          }
          break;
        }
      }
    }
  }
  return assignments;
}

/** Checks `GIT_CONFIG_*` environment variable assignments in a shell command for dangerous git execution config. */
function gitConfigEnvBlock(command) {
  const assignments = collectGitConfigEnvAssignments(command);
  if (!assignments.length) return null;
  const keyMap = new Map();
  const valMap = new Map();
  for (const { name, value } of assignments) {
    if (name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM') {
      const val = value.trim();
      if (val && !/^(?:\/dev\/null|nul)$/i.test(val)) {
        return `Blocked by safety hook: setting ${name}='${val}' is prohibited.`;
      }
    } else if (name === 'GIT_CONFIG_PARAMETERS') {
      const raw = value;
      for (const pair of raw.matchAll(/([a-z0-9_.-]+)\s*=\s*([^'"\s;]*)/gi)) {
        if (isDangerousGitConfig(pair[1], pair[2], true)) {
          return `Blocked by safety hook: dangerous git config key '${pair[1]}' in GIT_CONFIG_PARAMETERS is prohibited.`;
        }
      }
      if (/\b(?:core\.(?:hookspath|fsmonitor|sshcommand)|diff\.external|filter\.[^=\s]+\.(?:clean|smudge|process))\b/i.test(raw)
        && !/^['"]?(?:core\.fsmonitor|diff\.external)=(?:false|0|no|off|)['"]?(?:\s+['"]?(?:core\.fsmonitor|diff\.external)=(?:false|0|no|off|)['"]?)*$/i.test(raw.trim())) {
        return 'Blocked by safety hook: dangerous execution key in GIT_CONFIG_PARAMETERS is prohibited.';
      }
      if (/\balias\.[^=\s]+\s*=\s*['"]?\s*!/i.test(raw)) {
        return 'Blocked by safety hook: shell alias in GIT_CONFIG_PARAMETERS is prohibited.';
      }
    } else {
      const km = name.match(/^GIT_CONFIG_KEY_(\d+)$/);
      if (km) keyMap.set(km[1], value);
      const vm = name.match(/^GIT_CONFIG_VALUE_(\d+)$/);
      if (vm) valMap.set(vm[1], value);
    }
  }
  for (const [idx, key] of keyMap.entries()) {
    const hasLiteral = valMap.has(idx);
    const val = hasLiteral ? valMap.get(idx) : '';
    if (isDangerousGitConfig(key, val, true, { unknownValue: !hasLiteral })) {
      return `Blocked by safety hook: dangerous git config key '${key}' via GIT_CONFIG_KEY_${idx} is prohibited.`;
    }
  }
  return null;
}

/**
 * Checks every `git` invocation in `command` for:
 * - destructive operations: force push / `--mirror` / `+refspec`, `reset --hard`, `clean -f/--force` (non-dry-run),
 *   `checkout -- .` / `checkout .`, `restore .` (allowing `--staged`/`-S` alone)
 * - dangerous config execution keys via `-c`, `--config-env`, or `git config`
 * - `git add` targeting real `.env` files (allowing safe templates)
 */
function gitCommandBlock(command) {
  const envReason = gitConfigEnvBlock(command);
  if (envReason) return envReason;
  const text = command.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
  const calls = [...text.matchAll(/(?<![\w.-])git(?:\.exe)?["']?(?=[\s<>])/gi)];
  if (calls.length * text.length > SCAN_LIMIT) {
    return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
  }
  for (const hit of calls) {
    const rest = text.slice(hit.index + hit[0].length);
    for (const tokens of SHELL_TOKENS) {
      let redirected = false;
      let skipNext = false;
      let expectConfig = false;
      let expectConfigEnv = false;
      let sub = null;
      let options = true;
      let cleanForce = false;
      let cleanDryRun = false;
      let restoreStaged = false;
      let restoreWorktree = false;
      let restoreBroad = false;
      let configReadOnly = false;
      const configPos = [];
      for (const [, redirect, separator, word] of rest.matchAll(tokens)) {
        if (separator || word?.startsWith('#')) break;
        if (word && !redirected) {
          const arg = word.replace(/["']/g, '');
          if (expectConfig) {
            expectConfig = false;
            const eq = arg.indexOf('=');
            const key = eq >= 0 ? arg.slice(0, eq) : arg;
            const val = eq >= 0 ? arg.slice(eq + 1) : 'true';
            if (isDangerousGitConfig(key, val, true)) {
              return `Blocked by safety hook: dangerous git config '${key}' is prohibited.`;
            }
          } else if (expectConfigEnv) {
            expectConfigEnv = false;
            const eq = arg.indexOf('=');
            const key = eq >= 0 ? arg.slice(0, eq) : arg;
            if (isDangerousGitConfig(key, '', true, { unknownValue: true })) {
              return `Blocked by safety hook: dangerous git config '${key}' via --config-env is prohibited.`;
            }
          } else if (skipNext) {
            skipNext = false;
          } else if (sub === null) {
            if (arg === '--') break;
            if (arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              if (arg === '-c') expectConfig = true;
              else if (arg.startsWith('-c') && arg.length > 2 && !arg.startsWith('--')) {
                const body = arg.slice(2);
                const eq = body.indexOf('=');
                const key = eq >= 0 ? body.slice(0, eq) : body;
                const val = eq >= 0 ? body.slice(eq + 1) : 'true';
                if (isDangerousGitConfig(key, val, true)) {
                  return `Blocked by safety hook: dangerous git config '${key}' is prohibited.`;
                }
              } else if (lower === '--config-env') expectConfigEnv = true;
              else if (lower.startsWith('--config-env=')) {
                const body = arg.slice('--config-env='.length);
                const eq = body.indexOf('=');
                const key = eq >= 0 ? body.slice(0, eq) : body;
                if (isDangerousGitConfig(key, '', true, { unknownValue: true })) {
                  return `Blocked by safety hook: dangerous git config '${key}' via --config-env is prohibited.`;
                }
              } else if (GIT_GLOBAL_VALUE_OPTS.has(arg) || GIT_GLOBAL_VALUE_OPTS.has(lower)) {
                skipNext = true;
              }
            } else {
              sub = arg.toLowerCase();
              if (!['push', 'reset', 'clean', 'checkout', 'restore', 'config', 'add'].includes(sub)) break;
            }
          } else if (sub === 'reset') {
            if (options && arg === '--') options = false;
            else if (options && arg.toLowerCase() === '--hard') {
              return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
            }
          } else if (sub === 'push') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              // --mirror force-updates and deletes remote refs, like --force.
              if (lower.startsWith('--force') || lower === '--mirror' || (!lower.startsWith('-o') && /^-[a-z0-9]*f/i.test(arg))) {
                return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
              }
              if (GIT_PUSH_VALUE_OPTS.has(lower)) skipNext = true;
            } else if (/^\+\S/.test(arg)) {
              return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
            }
          } else if (sub === 'clean') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              if (lower === '--force') cleanForce = true;
              else if (lower === '--dry-run') cleanDryRun = true;
              else if (lower === '--exclude') skipNext = true;
              else if (!lower.startsWith('--')) {
                // Walk short flags left-to-right and stop at `-e`, which consumes the rest of the token as a pattern.
                for (let k = 1; k < arg.length; k += 1) {
                  const flag = arg[k];
                  if (flag === 'e') {
                    if (k === arg.length - 1) skipNext = true;
                    break;
                  }
                  if (flag === 'f') cleanForce = true;
                  else if (flag === 'n') cleanDryRun = true;
                }
              }
            }
          } else if (sub === 'checkout') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              if (GIT_CHECKOUT_VALUE_OPTS.has(arg) || GIT_CHECKOUT_VALUE_OPTS.has(arg.toLowerCase())) skipNext = true;
            } else if (isBroadGitPathspec(arg)) {
              return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
            }
          } else if (sub === 'restore') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              if (lower === '--staged') restoreStaged = true;
              else if (lower === '--worktree') restoreWorktree = true;
              else if (GIT_RESTORE_VALUE_OPTS.has(arg) || GIT_RESTORE_VALUE_OPTS.has(lower)) skipNext = true;
              else if (!lower.startsWith('--')) {
                // Walk short flags left-to-right and stop at `-s`, which consumes the rest of the token as tree-ish.
                for (let k = 1; k < arg.length; k += 1) {
                  const flag = arg[k];
                  if (flag === 's') {
                    if (k === arg.length - 1) skipNext = true;
                    break;
                  }
                  if (flag === 'S') restoreStaged = true;
                  else if (flag === 'W') restoreWorktree = true;
                }
              }
            } else if (isBroadGitPathspec(arg)) {
              restoreBroad = true;
            }
          } else if (sub === 'config') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              if (GIT_CONFIG_READ_OPTS.has(lower)) configReadOnly = true;
              else if (GIT_CONFIG_VALUE_OPTS.has(lower)) skipNext = true;
            } else {
              configPos.push(arg);
            }
          } else if (sub === 'add') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              if (GIT_ADD_VALUE_OPTS.has(arg.toLowerCase())) skipNext = true;
            } else if (isRealEnvPath(arg)) {
              return `Blocked by safety hook: staging secret file '${arg}' via git add is prohibited.`;
            }
          }
        }
        redirected = Boolean(redirect);
      }
      if (sub === 'clean' && cleanForce && !cleanDryRun) {
        return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
      }
      if (sub === 'restore' && restoreBroad && (restoreWorktree || !restoreStaged)) {
        return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
      }
      if (sub === 'config' && !configReadOnly) {
        const isSetSub = configPos[0]?.toLowerCase() === 'set';
        const key = isSetSub ? configPos[1] : configPos[0];
        const val = isSetSub ? configPos[2] : configPos[1];
        const hasVal = isSetSub ? configPos.length >= 3 : configPos.length >= 2;
        if (isDangerousGitConfig(key, val, hasVal)) {
          return `Blocked by safety hook: dangerous git config '${key}' is prohibited.`;
        }
      }
    }
  }
  return null;
}

const REMOTE_DOWNLOADERS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const REMOTE_EXEC_SINKS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd', 'eval', 'iex', 'invoke-expression',
]);
const REMOTE_DOWNLOADER_HINT_RE = /(?:(?<![\w.-])(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)(?:\.exe)?(?![\w.-])|\.downloadstring\s*\()/i;

/** Unquotes a shell word, properly unescaping `\"`/`\\` inside double quotes (and PowerShell `` `" `` / `""` / `''`). */
function unquoteShellArg(word, isPs = false) {
  if (typeof word !== 'string' || word.length < 2) return String(word ?? '');
  if (word[0] === "'" && word.at(-1) === "'") {
    const inner = word.slice(1, -1);
    return isPs ? inner.replace(/''/g, "'") : inner;
  }
  if (word[0] === '"' && word.at(-1) === '"') {
    const inner = word.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const c = inner[i];
      if (!isPs && c === '\\' && i + 1 < inner.length && '"\\$`'.includes(inner[i + 1])) {
        out += inner[i + 1];
        i += 1;
      } else if (isPs && c === '`' && i + 1 < inner.length && '"`$'.includes(inner[i + 1])) {
        out += inner[i + 1];
        i += 1;
      } else if (isPs && c === '"' && inner[i + 1] === '"') {
        out += '"';
        i += 1;
      } else {
        out += c;
      }
    }
    return out;
  }
  return unquotePlain(word);
}

function normalizeCmdName(raw) {
  let word = unquoteShellArg(String(raw ?? '').trim(), false);
  word = word.replace(/^[\\&]+/, '');
  let base = word.split(/[\\/]/).at(-1).replace(/^[a-z]:/i, '').toLowerCase();
  if (base.endsWith('.exe')) base = base.slice(0, -4);
  return base;
}

/** Splits a shell string into top-level tokens respecting POSIX/PowerShell quotes, `$(...)`, and `{ ... }` groups. */
function lexSimpleShell(text) {
  const tokens = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r')) i += 1;
    if (i >= n) break;
    const ch = text[i];
    if (ch === '<' && text[i + 1] === '#') {
      const close = text.indexOf('#>', i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;&|(){}]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i + 1);
      if (nl < 0) break;
      tokens.push({ type: 'sep', text: '\n' });
      i = nl + 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      tokens.push({ type: 'sep', text: ch });
      i += 1;
      continue;
    }
    if (ch === '&' && text[i + 1] === '&') {
      tokens.push({ type: 'sep', text: '&&' });
      i += 2;
      continue;
    }
    if (ch === '|' && text[i + 1] === '|') {
      tokens.push({ type: 'sep', text: '||' });
      i += 2;
      continue;
    }
    if (ch === '|') {
      tokens.push({ type: 'pipe', text: '|' });
      i += 1;
      continue;
    }
    const redir = text.slice(i).match(/^(\d*(?:&>>?|>>?\||>>?&?|<<<|<<-?|<+))/);
    if (redir && !(redir[0] === '<' && text[i + 1] === '(')) {
      tokens.push({ type: 'redir', text: redir[1] });
      i += redir[1].length;
      continue;
    }
    if (ch === '&' && text[i + 1] !== '>') {
      tokens.push({ type: 'sep', text: '&' });
      i += 1;
      continue;
    }
    const start = i;
    while (i < n) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '|') break;
      if (c === '&' && (text[i + 1] === '&' || text[i + 1] === '>' || i > start)) break;
      if ((c === '>' || (c === '<' && text[i + 1] !== '(')) && !(c === '<' && text[i + 1] === '#')) break;
      if (c === "'") {
        i += 1;
        while (i < n) {
          if (text[i] === "'") { i += 1; break; }
          i += 1;
        }
      } else if (c === '"') {
        i += 1;
        while (i < n) {
          if ((text[i] === '\\' || text[i] === '`') && i + 1 < n) i += 2;
          else if (text[i] === '"') { i += 1; break; }
          else i += 1;
        }
      } else if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(') {
        i += 2;
        let depth = 1;
        let q = null;
        while (i < n && depth > 0) {
          const p = text[i];
          if (q === "'") {
            if (p === "'") q = null;
            i += 1;
          } else if (q === '"') {
            if ((p === '\\' || p === '`') && i + 1 < n) i += 2;
            else { if (p === '"') q = null; i += 1; }
          } else if (p === "'" || p === '"') {
            q = p;
            i += 1;
          } else if (p === '(') {
            depth += 1;
            i += 1;
          } else if (p === ')') {
            depth -= 1;
            i += 1;
          } else {
            i += 1;
          }
        }
      } else if (c === '(') {
        i += 1;
        let depth = 1;
        let q = null;
        while (i < n && depth > 0) {
          const p = text[i];
          if (q === "'") {
            if (p === "'") q = null;
            i += 1;
          } else if (q === '"') {
            if ((p === '\\' || p === '`') && i + 1 < n) i += 2;
            else { if (p === '"') q = null; i += 1; }
          } else if (p === "'" || p === '"') {
            q = p;
            i += 1;
          } else if (p === '(') {
            depth += 1;
            i += 1;
          } else if (p === ')') {
            depth -= 1;
            i += 1;
          } else {
            i += 1;
          }
        }
      } else if (c === '\\' && i + 1 < n) {
        i += 2;
      } else {
        i += 1;
      }
    }
    if (i > start) tokens.push({ type: 'word', text: text.slice(start, i) });
    else i += 1;
  }
  return tokens;
}

/** Splits lexed shell tokens into pipelines, preserving `{ ...; }` brace groups as single pipeline stages. */
function splitPipelines(tokens) {
  const pipelines = [];
  let currentPipeline = [];
  let currentCmd = [];
  let braceDepth = 0;
  for (const tok of tokens) {
    if (tok.type === 'word') {
      if (tok.text === '{') braceDepth += 1;
      else if (tok.text === '}' && braceDepth > 0) braceDepth -= 1;
      currentCmd.push(tok);
    } else if (braceDepth > 0) {
      currentCmd.push(tok);
    } else if (tok.type === 'sep') {
      if (currentCmd.length) currentPipeline.push(currentCmd);
      if (currentPipeline.length) pipelines.push(currentPipeline);
      currentCmd = [];
      currentPipeline = [];
    } else if (tok.type === 'pipe') {
      if (currentCmd.length) currentPipeline.push(currentCmd);
      currentCmd = [];
    } else {
      currentCmd.push(tok);
    }
  }
  if (currentCmd.length) currentPipeline.push(currentCmd);
  if (currentPipeline.length) pipelines.push(currentPipeline);
  return pipelines;
}

/** Resolves the effective command name and remaining words of a simple command (skipping env assignments & wrappers). */
function unwrapSimpleCommand(cmdTokens) {
  const words = [];
  let redirected = false;
  for (const tok of cmdTokens) {
    if (tok.type === 'redir') { redirected = true; continue; }
    if (redirected) { redirected = false; continue; }
    if (tok.type === 'word') words.push(tok.text);
  }
  let idx = 0;
  while (idx < words.length) {
    const plain = unquotePlain(words[idx]);
    if (SHELL_RUNNER_ASSIGNMENT_RE.test(plain)) { idx += 1; continue; }
    const name = normalizeCmdName(words[idx]);
    if (SHELL_RUNNER_WRAPPERS.has(name)) {
      idx += 1;
      while (idx < words.length) {
        const opt = unquotePlain(words[idx]);
        if (!SHELL_RUNNER_OPTION_RE.test(opt) && !SHELL_RUNNER_ASSIGNMENT_RE.test(opt)) break;
        idx += 1;
      }
      continue;
    }
    return { name, args: words.slice(idx + 1) };
  }
  return { name: '', args: [] };
}

/** Extracts inner command strings from `sh -c "..."`, `bash -c '...'`, `pwsh -Command "..."`, `eval "..."`, etc. */
function extractShellRunnerPayloads(command, depth = 0) {
  if (depth > 2) return [];
  const unfolded = command.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
  const pipelines = splitPipelines(lexSimpleShell(unfolded));
  const payloads = [];
  const seen = new Set([command]);
  const addPayload = (inner) => {
    if (!inner || !inner.trim() || seen.has(inner)) return;
    seen.add(inner);
    payloads.push(inner);
    for (const nested of extractShellRunnerPayloads(inner, depth + 1)) {
      if (!seen.has(nested)) {
        seen.add(nested);
        payloads.push(nested);
      }
    }
  };
  for (const pipeline of pipelines) {
    for (const cmdTokens of pipeline) {
      const { name, args } = unwrapSimpleCommand(cmdTokens);
      if (!SHELL_RUNNER_NAMES.has(name) || !args.length) continue;
      // Unquote under both POSIX and PowerShell outer-shell escaping rules so cross-shell calls
      // (e.g. `pwsh -Command "echo ... > \".env\""` from bash, or `bash -c "echo ... > `".env`""` from PowerShell) are caught.
      if (name === 'eval' || name === 'iex' || name === 'invoke-expression') {
        addPayload(args.map((arg) => unquoteShellArg(arg, false)).join(' '));
        addPayload(args.map((arg) => unquoteShellArg(arg, true)).join(' '));
      } else {
        for (let i = 0; i < args.length; i += 1) {
          const opt = unquotePlain(args[i]).toLowerCase();
          if (['-c', '-lc', '-command', '/c'].includes(opt) && i + 1 < args.length) {
            addPayload(unquoteShellArg(args[i + 1], false));
            addPayload(unquoteShellArg(args[i + 1], true));
            break;
          }
        }
      }
    }
  }
  return payloads;
}

/** True when a pipeline stage executes a remote downloader directly or inside a grouped subshell `(...)` / `{ ...; }`. */
function stageHasDownloader(cmdTokens, name) {
  if (REMOTE_DOWNLOADERS.has(name)) return true;
  const firstWord = cmdTokens.find((tok) => tok.type === 'word')?.text ?? '';
  if (firstWord === '{' || /^\(?\$?\(/.test(firstWord) || firstWord.startsWith('(')) {
    const stageText = cmdTokens.map((tok) => tok.text).join(' ');
    return REMOTE_DOWNLOADER_HINT_RE.test(stageText);
  }
  return false;
}

/** Blocks piped remote shell execution (`curl|wget|iwr|irm ... | sh|bash|iex` and `iex (irm ...)` / `bash <(curl ...)`). */
function remoteShellExecBlock(command) {
  const candidates = [command, ...extractShellRunnerPayloads(command)];
  for (const candidate of candidates) {
    const unfolded = candidate.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
    const pipelines = splitPipelines(lexSimpleShell(unfolded));
    for (const pipeline of pipelines) {
      let sawDownloader = false;
      for (const cmdTokens of pipeline) {
        const { name, args } = unwrapSimpleCommand(cmdTokens);
        if (stageHasDownloader(cmdTokens, name)) {
          sawDownloader = true;
          continue;
        }
        if (sawDownloader && REMOTE_EXEC_SINKS.has(name)) {
          return 'Blocked by safety hook: piped remote shell execution is prohibited.';
        }
        if ((REMOTE_EXEC_SINKS.has(name) || name === 'source' || name === '.') && args.length) {
          const joined = args.join(' ');
          if (/(?:<\(|\$\(|`|^\()/.test(joined) && REMOTE_DOWNLOADER_HINT_RE.test(joined)) {
            return 'Blocked by safety hook: remote shell execution is prohibited.';
          }
        }
      }
    }
  }
  return null;
}

const OUTPUT_REDIR_RE = /^(?:\d+|&)?>>?\|?$/;
const SHELL_COPY_MOVE_CMDS = new Set(['cp', 'mv', 'install', 'copy-item', 'cpi', 'move-item', 'mi']);
const SHELL_PS_WRITE_CMDS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file']);
const SHELL_COPY_VALUE_OPTS = new Set(['-t', '--target-directory', '-s', '--suffix']);
const PS_DEST_OPT_RE = /^-(?:d(?:e(?:s(?:t(?:i(?:n(?:a(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?)?)?)?)(?::(.*))?$/i;
const PS_COPY_SOURCE_OPT_RE = /^-(?:p(?:a(?:t(?:h)?)?)?|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|lp)(?::.*)?$/i;
const PS_COPY_OTHER_VALUE_OPT_RE = /^-(?:filter|include|exclude|credential|erroraction|ea|warningaction|wa|outvariable|ov)(?::.*)?$/i;
const PS_WRITE_PATH_OPT_RE = /^-(?:p(?:a(?:t(?:h)?)?)?|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|f(?:i(?:l(?:e(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?|lp)(?::(.*))?$/i;
const PS_WRITE_VALUE_OPT_RE = /^-(?:e(?:n(?:c(?:o(?:d(?:i(?:n(?:g)?)?)?)?)?)?)?|v(?:a(?:l(?:u(?:e)?)?)?)?|s(?:t(?:r(?:e(?:a(?:m)?)?)?)?)?|d(?:e(?:l(?:i(?:m(?:i(?:t(?:e(?:r)?)?)?)?)?)?)?)?|w(?:i(?:d(?:t(?:h)?)?)?)?|in(?:p(?:u(?:t(?:o(?:b(?:j(?:e(?:c(?:t)?)?)?)?)?)?)?)?)?|filter|include|exclude|credential|erroraction|ea|warningaction|wa|outvariable|ov)$/i;

/** Blocks shell redirections and file-writing commands targeting real `.env`, `.git/` (except `info/exclude`), or `~/.gitconfig`. */
function shellSensitiveWriteBlock(command) {
  const checkTarget = (rawTarget) => {
    const target = unquoteShellArg(String(rawTarget ?? '').trim(), false);
    if (!target) return null;
    if (isRealEnvPath(target)) {
      return `Blocked by safety hook: shell write to secret file '${target}' is prohibited.`;
    }
    if (isGitInternalOrConfigPath(target)) {
      return `Blocked by safety hook: modifying git internal/config file '${target}' is prohibited.`;
    }
    return null;
  };
  const candidates = [command, ...extractShellRunnerPayloads(command)];
  for (const candidate of candidates) {
    const unfolded = candidate.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
    const pipelines = splitPipelines(lexSimpleShell(unfolded));
    for (const pipeline of pipelines) {
      for (const cmdTokens of pipeline) {
        // 1. Check output redirections on this command.
        for (let i = 0; i < cmdTokens.length; i += 1) {
          const tok = cmdTokens[i];
          if (tok.type === 'redir' && OUTPUT_REDIR_RE.test(tok.text) && cmdTokens[i + 1]?.type === 'word') {
            const hit = checkTarget(cmdTokens[i + 1].text);
            if (hit) return hit;
          }
        }
        // 2. Check file-writing commands (`tee`, `sed -i`, `cp`, `mv`, `dd of=`, PS write cmdlets).
        const { name, args } = unwrapSimpleCommand(cmdTokens);
        if (!name || !args.length) continue;
        if (name === 'tee') {
          let opts = true;
          for (const raw of args) {
            const arg = unquoteShellArg(raw, false);
            if (opts && arg === '--') { opts = false; continue; }
            if (opts && arg.startsWith('-')) continue;
            const hit = checkTarget(arg);
            if (hit) return hit;
          }
        } else if (name === 'sed') {
          let inPlace = false;
          let hasExplicitExpr = false;
          let skipNext = false;
          let opts = true;
          const pos = [];
          for (const raw of args) {
            const arg = unquoteShellArg(raw, false);
            if (skipNext) { skipNext = false; continue; }
            if (opts && arg === '--') { opts = false; continue; }
            if (opts && arg.startsWith('-')) {
              if (arg === '-i' || arg.startsWith('-i') || arg === '--in-place' || arg.startsWith('--in-place=')) inPlace = true;
              else if (!arg.startsWith('--') && /i/.test(arg.slice(1))) inPlace = true;
              if (arg === '-e' || arg === '-f' || arg === '--expression' || arg === '--file') {
                hasExplicitExpr = true;
                skipNext = true;
              } else if (arg.startsWith('--expression=') || arg.startsWith('--file=')) {
                hasExplicitExpr = true;
              }
            } else {
              pos.push(arg);
            }
          }
          if (inPlace) {
            const targets = hasExplicitExpr ? pos : pos.slice(1);
            for (const target of targets) {
              const hit = checkTarget(target);
              if (hit) return hit;
            }
          }
        } else if (SHELL_COPY_MOVE_CMDS.has(name)) {
          const isPsCopy = ['copy-item', 'cpi', 'move-item', 'mi'].includes(name);
          let opts = true;
          let expectDest = false;
          let skipNext = false;
          let hasExplicitSource = false;
          let explicitDest = null;
          const pos = [];
          for (const raw of args) {
            const arg = unquoteShellArg(raw, isPsCopy);
            if (expectDest) { expectDest = false; explicitDest = arg; continue; }
            if (skipNext) { skipNext = false; continue; }
            if (opts && arg === '--') { opts = false; continue; }
            if (opts && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              const psDest = isPsCopy ? arg.match(PS_DEST_OPT_RE) : null;
              if (psDest) {
                if (psDest[1] !== undefined && psDest[1] !== '') explicitDest = psDest[1];
                else expectDest = true;
              } else if (lower === '-t' || lower === '--target-directory') {
                expectDest = true;
              } else if (lower.startsWith('--target-directory=')) {
                explicitDest = arg.slice('--target-directory='.length);
              } else if (SHELL_COPY_VALUE_OPTS.has(lower)) {
                skipNext = true;
              } else if (isPsCopy && PS_COPY_SOURCE_OPT_RE.test(arg)) {
                hasExplicitSource = true;
                if (!arg.includes(':') || arg.endsWith(':')) skipNext = true;
              } else if (isPsCopy && PS_COPY_OTHER_VALUE_OPT_RE.test(arg)) {
                if (!arg.includes(':') || arg.endsWith(':')) skipNext = true;
              }
            } else {
              pos.push(arg);
            }
          }
          const dest = explicitDest ?? (hasExplicitSource ? pos[0] : (pos.length >= 2 ? pos.at(-1) : null));
          if (dest) {
            const hit = checkTarget(dest);
            if (hit) return hit;
          }
        } else if (SHELL_PS_WRITE_CMDS.has(name)) {
          let expectPath = false;
          let skipNext = false;
          let explicitPath = null;
          const pos = [];
          for (const raw of args) {
            const arg = unquoteShellArg(raw, true);
            if (expectPath) { expectPath = false; explicitPath = arg; continue; }
            if (skipNext) { skipNext = false; continue; }
            if (arg.startsWith('-')) {
              const m = arg.match(PS_WRITE_PATH_OPT_RE);
              if (m) {
                if (m[1] !== undefined && m[1] !== '') explicitPath = m[1];
                else expectPath = true;
              } else {
                const colon = arg.indexOf(':');
                const optName = colon >= 0 ? arg.slice(0, colon) : arg;
                if ((colon < 0 || arg.endsWith(':')) && PS_WRITE_VALUE_OPT_RE.test(optName)) {
                  skipNext = true;
                }
              }
            } else {
              pos.push(arg);
            }
          }
          const target = explicitPath ?? pos[0];
          if (target) {
            const hit = checkTarget(target);
            if (hit) return hit;
          }
        } else if (name === 'dd') {
          for (const raw of args) {
            const arg = unquoteShellArg(raw, false);
            if (/^of=/i.test(arg)) {
              const hit = checkTarget(arg.slice(3));
              if (hit) return hit;
            }
          }
        }
      }
    }
  }
  return null;
}

const PS_REMOVE_RE = /(?:(?<![\w.-])(?:[a-z0-9_.]*\\)?remove-item|(?<![\w./\\-])(?:ri|rd|rmdir|del|erase))["']?(?=[\s<>])/gi;
// Unambiguous PowerShell prefix of -Recurse (-r .. -recurse), excluding explicit :$false / :0.
const PS_RECURSE_RE = /^-(?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?)(?::(?:\$true|1))?$/i;
const PS_RECURSE_COLON_RE = /^-(?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?):$/i;
const PS_PATH_OPT_RE = /^-(?:p(?:a(?:t(?:h)?)?)?|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|lp|pspath)(?::(.*))?$/i;
const PS_NON_PATH_VALUE_OPTS = new Set([
  '-filter', '-include', '-exclude', '-stream', '-credential',
  '-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-ia',
  '-errorvariable', '-ev', '-warningvariable', '-wv', '-informationvariable', '-iv',
  '-outvariable', '-ov', '-outbuffer', '-ob', '-pipelinevariable', '-pv', '-progressaction',
]);

const PS_REDIR_RE = /^\d*(?:&>>?|>>?&?|<+)/;

/**
 * Linear O(n) PowerShell argument tokenizer supporting `<# ... #>` inline block comments, arbitrary
 * parenthesized nesting (`(((pwd)))`), `${...}` braced variables, `@(...)` / `$(...)`, and both
 * quote-aware and quote-ignoring passes (so `pwsh -Command "Remove-Item <# ... #> -Recurse ."` is caught).
 */
function tokenizePsArgs(rest, ignoreQuotes) {
  const out = [];
  let i = 0;
  const n = rest.length;
  while (i < n) {
    while (i < n && (rest[i] === ' ' || rest[i] === '\t' || rest[i] === '\r')) i += 1;
    if (i >= n) break;
    const ch = rest[i];
    if (ch === '<' && rest[i + 1] === '#') {
      const close = rest.indexOf('#>', i + 2);
      i = close >= 0 ? close + 2 : n;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '{' || ch === '}' || ch === ')' || ch === '#') {
      out.push({ type: 'sep', text: ch });
      break;
    }
    const redir = rest.slice(i).match(PS_REDIR_RE);
    if (redir) {
      out.push({ type: 'redirect', text: redir[0] });
      i += redir[0].length;
      continue;
    }
    const start = i;
    while (i < n) {
      const c = rest[i];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ';' || c === '&' || c === '|' || c === '{' || c === '}' || c === ')' || c === '<' || c === '>') {
        break;
      }
      if (!ignoreQuotes && c === "'") {
        i += 1;
        while (i < n) {
          if (rest[i] === "'" && rest[i + 1] === "'") i += 2;
          else if (rest[i] === "'") { i += 1; break; }
          else i += 1;
        }
      } else if (!ignoreQuotes && c === '"') {
        i += 1;
        while (i < n) {
          if (rest[i] === '`' && i + 1 < n) i += 2;
          else if (rest[i] === '"' && rest[i + 1] === '"') i += 2;
          else if (rest[i] === '"') { i += 1; break; }
          else i += 1;
        }
      } else if (c === '$' && rest[i + 1] === '{') {
        const close = rest.indexOf('}', i + 2);
        i = close >= 0 ? close + 1 : n;
      } else if (c === '(' || ((c === '@' || c === '$') && rest[i + 1] === '(')) {
        i += c === '(' ? 1 : 2;
        let depth = 1;
        let q = null;
        while (i < n && depth > 0) {
          const p = rest[i];
          if (!ignoreQuotes && q === "'") {
            if (p === "'" && rest[i + 1] === "'") i += 2;
            else { if (p === "'") q = null; i += 1; }
          } else if (!ignoreQuotes && q === '"') {
            if (p === '`' && i + 1 < n) i += 2;
            else if (p === '"' && rest[i + 1] === '"') i += 2;
            else { if (p === '"') q = null; i += 1; }
          } else if (!ignoreQuotes && (p === "'" || p === '"')) {
            q = p;
            i += 1;
          } else if (p === '(') {
            depth += 1;
            i += 1;
          } else if (p === ')') {
            depth -= 1;
            i += 1;
          } else {
            i += 1;
          }
        }
      } else if (!ignoreQuotes && c === '`' && i + 1 < n) {
        i += 2;
      } else {
        i += 1;
      }
    }
    if (i > start) out.push({ type: 'word', text: rest.slice(start, i) });
    else i += 1;
  }
  return out;
}

/** PowerShell targets also block parenthesized command substitutions like `(Get-Location)`, `(pwd).Path`, `(((pwd)))`, `@(...)`. */
function isPsProtectedTarget(arg) {
  return /^@?\(/.test(arg) || isProtectedTarget(arg);
}

/** Expands one top-level comma-separated PowerShell path item; inside `@(...)` only pure quoted string literals are safe. */
function expandPsTargetItem(rawItem) {
  const item = rawItem.trim();
  if (!item) return [];
  if (item.startsWith('@(')) {
    if (!item.endsWith(')')) return ['$()'];
    const inner = item.slice(2, -1);
    const entries = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote === "'") {
        cur += ch;
        if (ch === "'" && inner[i + 1] === "'") { cur += "'"; i += 1; }
        else if (ch === "'") quote = null;
      } else if (quote === '"') {
        if (ch === '`' && i + 1 < inner.length) { cur += ch + inner[i + 1]; i += 1; }
        else if (ch === '"' && inner[i + 1] === '"') { cur += '""'; i += 1; }
        else { cur += ch; if (ch === '"') quote = null; }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
      } else if (ch === ';' || ch === '\n' || ch === '|') {
        return ['$()'];
      } else if (ch === ',') {
        entries.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (quote !== null) return ['$()'];
    if (cur.trim()) entries.push(cur.trim());
    if (!entries.length) return [];
    const targets = [];
    for (const entry of entries) {
      if (entry.length >= 2 && entry[0] === "'" && entry.at(-1) === "'" && /^(?:[^']|'')*$/.test(entry.slice(1, -1))) {
        targets.push(entry.slice(1, -1).replace(/''/g, "'"));
      } else if (entry.length >= 2 && entry[0] === '"' && entry.at(-1) === '"' && /^(?:`.|""|[^"`])*$/.test(entry.slice(1, -1))) {
        targets.push(entry.slice(1, -1));
      } else {
        // Unquoted command/expression inside `@(...)` (e.g. `@(pwd)`, `@('dist', Get-Location)`).
        return ['$()'];
      }
    }
    return targets.filter(Boolean);
  }
  const stripped = item.replace(/["']/g, '');
  return stripped ? [stripped] : [];
}

/**
 * Extracts target strings from a PowerShell path word by splitting top-level commas first
 * (handling `dist,@(pwd)`, `'dist',@('C:\')`, `@('dist'), 'cache'`, `-Path:dist,@('~')`),
 * then expanding each item.
 */
function splitPsTargets(raw) {
  const text = raw.trim();
  const parts = [];
  let cur = '';
  let quote = null;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'" && text[i + 1] === "'") { cur += "'"; i += 1; }
      else if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '`' && i + 1 < text.length) { cur += ch + text[i + 1]; i += 1; }
      else if (ch === '"' && text[i + 1] === '"') { cur += '""'; i += 1; }
      else { cur += ch; if (ch === '"') quote = null; }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      parenDepth += 1;
      cur += ch;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
    } else if (ch === ',' && parenDepth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts.flatMap(expandPsTargetItem);
}

/** True when any PowerShell recursive removal (Remove-Item/ri/rd/rmdir/del/erase with -Recurse/-r) has a protected target. */
function removesProtectedPowerShell(command) {
  const text = command.replace(/`\r?\n/g, ' ');
  const removals = [...text.matchAll(PS_REMOVE_RE)];
  if (removals.length * text.length > SCAN_LIMIT) return true;
  return removals.some((hit) => {
    const rest = text.slice(hit.index + hit[0].length);
    return [false, true].some((ignoreQuotes) => {
      let redirected = false;
      let options = true;
      let skipNext = false;
      let expectPath = false;
      let expectRecurseBool = false;
      let recursive = false;
      let dangerous = false;
      for (const token of tokenizePsArgs(rest, ignoreQuotes)) {
        if (token.type === 'sep') break;
        if (token.type === 'word' && !redirected) {
          const word = token.text;
          const arg = word.replace(/["']/g, '');
          if (expectRecurseBool) {
            expectRecurseBool = false;
            if (/^(?:\$true|1)$/i.test(arg)) recursive = true;
          } else if (skipNext) {
            skipNext = false;
          } else if (expectPath) {
            expectPath = false;
            if (splitPsTargets(word).some(isPsProtectedTarget)) dangerous = true;
          } else if (options && arg === '--') {
            options = false;
          } else if (options && /^-./.test(arg)) {
            if (PS_RECURSE_RE.test(arg)) {
              recursive = true;
            } else if (PS_RECURSE_COLON_RE.test(arg) && word.endsWith(':')) {
              expectRecurseBool = true;
            } else {
              const pathMatch = word.match(PS_PATH_OPT_RE) ?? arg.match(PS_PATH_OPT_RE);
              if (pathMatch) {
                if (pathMatch[1] !== undefined && (pathMatch[1] !== '' || !word.endsWith(':'))) {
                  if (splitPsTargets(pathMatch[1]).some(isPsProtectedTarget)) dangerous = true;
                } else {
                  expectPath = true;
                }
              } else {
                const colon = arg.indexOf(':');
                const optName = (colon >= 0 ? arg.slice(0, colon) : arg).toLowerCase();
                if ((colon < 0 || word.endsWith(':')) && PS_NON_PATH_VALUE_OPTS.has(optName)) skipNext = true;
              }
            }
          } else if (splitPsTargets(word).some(isPsProtectedTarget)) {
            dangerous = true;
          }
        }
        redirected = token.type === 'redirect';
      }
      return recursive && dangerous;
    });
  });
}

/** True when any recursive "rm" or PowerShell recursive removal in the command has a protected target. */
function removesProtected(command) {
  if (removesProtectedPowerShell(command)) return true;
  const text = command.replace(/\\\r?\n/g, ' ');
  const removals = [...text.matchAll(/(?<![\w.-])rm(?:\.exe)?["']?(?=[\s<>])/gi)];
  // Each rm rescans the rest of the command, so one too costly to check before the hook times out is blocked.
  if (removals.length * text.length > SCAN_LIMIT) return true;
  return removals.some((rm) => {
    let rest = text.slice(rm.index + rm[0].length);
    // Unless the rm is itself inside backticks, a later backtick pair is a substituted argument.
    if (text.slice(0, rm.index).split('`').length % 2) rest = rest.replace(/`[^`]*`/g, '$()');
    return SHELL_TOKENS.some((tokens) => {
      let redirected = false;
      let options = true;
      let recursive = false;
      let dangerous = false;
      for (const [, redirect, separator, word] of rest.matchAll(tokens)) {
        if (separator || word?.startsWith('#')) break;
        if (word && !redirected) {
          const arg = word.replace(/["']/g, '');
          if (options && arg === '--') options = false;
          else if (options && /^-./.test(arg)) {
            recursive ||= /^-[a-z]*r/i.test(arg) || '--recursive'.startsWith(arg.toLowerCase());
          } else if (arg && isProtectedTarget(arg)) dangerous = true; // An empty argument ("") names nothing.
        }
        redirected = Boolean(redirect);
      }
      return recursive && dangerous;
    });
  });
}

function cooldownBlock(configDir, models, providers, config) {
  try {
    const data = readCooldowns(path.join(configDir, COOLDOWN_FILE));
    for (const model of models.length ? models : [undefined]) {
      const lock = isLocked(data, { providers, model, config });
      if (lock) {
        return `Blocked by cooldown hook: '${lock.key}' is on active cooldown until ${lock.until} `
          + `(scope: ${lock.scope}; window: ${lock.window}; reason: ${lock.reason}).`;
      }
    }
  } catch (error) {
    warn(`ignoring ${COOLDOWN_FILE} (${error.name})`);
  }
  return null;
}

/** Why one requested model is refused, or null. The order of the checks decides which reason is reported. */
function modelBlock(model, { providers, config, availability, allowed, known, knownByProvider, allCanonical }) {
  const target = resolveTarget({ providers, model }, config);
  if (target.conflict) return `Blocked by allowlist hook: ${target.conflict}.`;
  const keys = [...modelKeys(model, config)];
  if ([model, ...keys].some((name) => matchRetired(name, config.retiredModels))) {
    return `Blocked by allowlist hook: model '${model}' is banned (retired).`;
  }
  if ([model, normalizeModel(model)].some((name) => isBanned(name, config.bannedModels, config))) {
    return `Blocked by allowlist hook: model '${model}' is banned.`;
  }
  if (isPlanRestricted(config.planRestrictedModels, target.provider, model, config)) {
    return `Blocked by plan hook: model '${model}' is plan-restricted on the configured subscription.`;
  }
  const restriction = restrictedBy(availability, target.provider, model, Date.now(), config);
  if (restriction) {
    const until = Date.parse(restriction.until);
    return `Blocked by availability hook: model '${model}' is ${restriction.status} on ${target.provider}`
      + `${Number.isNaN(until) ? '' : ` until ${new Date(until).toISOString()}`}.`;
  }
  const perProvider = isSupportedSchema(config) || target.crossHosted
    || providers.some((p) => canonicalProvider(p) !== null) || allCanonical;
  const pool = perProvider && target.provider ? (knownByProvider.get(target.provider) ?? new Set()) : known;
  if (!keys.some((key) => pool.has(key))) {
    return `Blocked by allowlist hook: model '${model}' is outside the ${allowed.length}-model allowlist.`;
  }
  return null;
}

function optionModels(ref) {
  const options = prop(ref, 'options');
  if (Array.isArray(options)) {
    return options
      .filter((entry) => typeof prop(entry, 'id') === 'string' && same(prop(entry, 'id'), 'model'))
      .map((entry) => str(prop(entry, 'value')))
      .filter(Boolean);
  }
  if (isObject(options)) {
    const value = str(prop(options, 'model'));
    return value ? [value] : [];
  }
  return [];
}

const TOOL_CALL_RE = /(?:^|[_:])tool_call$/i;
const ACP_NAME_CORE = 'a["\'\\\\`]*c["\'\\\\`]*p["\'\\\\`]*-["\'\\\\`]*m["\'\\\\`]*c["\'\\\\`]*p["\'\\\\`]*-["\'\\\\`]*c["\'\\\\`]*a["\'\\\\`]*l["\'\\\\`]*l';
const ACP_CORE_POSIX = new RegExp(`(?:${ACP_NAME_CORE}|\\$\\{?T3_ACP_MCP_CALL\\}?)`, 'gi');
const ACP_CORE_PS = new RegExp(`(?:${ACP_NAME_CORE}|\\$\\{?(?:env:)?T3_ACP_MCP_CALL\\}?|%T3_ACP_MCP_CALL%)`, 'gi');
const SHELL_RUNNER_NAMES = new Set(['bash', 'zsh', 'dash', 'ash', 'ksh', 'sh', 'pwsh', 'powershell', 'cmd', 'eval', 'iex', 'invoke-expression']);
const SHELL_RUNNER_WRAPPERS = new Set(['command', 'exec', 'builtin', 'nohup', 'time', 'sudo', 'env']);
const SHELL_RUNNER_ASSIGNMENT_RE = /^[a-z_]\w*=\S+$/i;
const SHELL_RUNNER_OPTION_RE = /^-[a-z0-9-]+$/i;

function isShellRunnerPrefix(owner) {
  const words = owner.trim().split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < words.length) {
    let word = words[index];
    while (word.length && `"'\\\``.includes(word[0])) word = word.slice(1);
    while (word.length && `"'\\\``.includes(word.at(-1))) word = word.slice(0, -1);
    if (SHELL_RUNNER_ASSIGNMENT_RE.test(word)) {
      index += 1;
      continue;
    }
    let basename = word.split(/[\\/]/).at(-1).replace(/^[a-z]:/i, '').toLowerCase();
    if (basename.endsWith('.exe')) basename = basename.slice(0, -4);
    if (SHELL_RUNNER_WRAPPERS.has(basename)) {
      index += 1;
      while (index < words.length) {
        let option = words[index];
        while (option.length && `"'\\\``.includes(option[0])) option = option.slice(1);
        while (option.length && `"'\\\``.includes(option.at(-1))) option = option.slice(0, -1);
        if (!SHELL_RUNNER_OPTION_RE.test(option) && !SHELL_RUNNER_ASSIGNMENT_RE.test(option)) break;
        index += 1;
      }
      continue;
    }
    return SHELL_RUNNER_NAMES.has(basename);
  }
  return false;
}
const STDIN_FILE_REDIR_RE = /^0*(?:<<-?|<)(?!<)/;
const STDIN_ANY_REDIR_RE = /^0*(?:<<<|<<-?|<)/;
const STDIN_HERESTR_RE = /^0*<<<$/;
const STRICT_POSIX_DOUBLE_JSON = /^"(?:\\.|[^"\\$'`])*"$/;
// Dialect-pure tokenizers: POSIX leads words with `\.` (dropping `\;` from separators); PS leads with `` `. `` and handles `""` inside `"..."`.
const ACP_SHELL_TOKENS_POSIX = /(\d*(?:&>>?|>>?&?|<<<|<<-?|<+))|([\n;&|()`{}])|((?:\\[^\r\n]|"(?:\\.|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|\$\(|[^\s;&|<>()`{}"'\\]|["'])+)/g;
const ACP_SHELL_TOKENS_PS = /(\d*(?:&>>?|>>?&?|<<<|<<-?|<+))|([\n;&|(){}])|((?:`[^\r\n]|"(?:`.|""|[^"`])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|\$\(|[^\s;&|<>(){}"'`]|["'])+)/g;

function unquotePlain(word) {
  if (word.length >= 2 && ((word[0] === "'" && word.at(-1) === "'") || (word[0] === '"' && word.at(-1) === '"'))) {
    return word.slice(1, -1);
  }
  return word.replace(/["']/g, '');
}

/** True when single and double quotes inside `slice` are balanced (respecting dialect escapes). */
function hasBalancedQuotes(slice, ps) {
  let quote = null;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (!ps && ch === '\\' && i + 1 < slice.length) i += 1;
      else if (ps && ch === '`' && i + 1 < slice.length) i += 1;
      else if (ch === '"') quote = null;
    } else if (!ps && ch === '\\' && i + 1 < slice.length) {
      i += 1;
    } else if (ps && ch === '`' && i + 1 < slice.length) {
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote === null;
}

/**
 * Expands a core `acp-mcp-call` / `T3_ACP_MCP_CALL` match to its surrounding single-word path/quotes/parens,
 * without swallowing an unclosed outer quote (so `rg "acp-mcp-call delegate_task"` stays inside quotes).
 * Returns `{ start, end }` or null if the match is embedded inside a longer identifier or has no trailing delimiter.
 */
function expandCallBounds(text, matchStart, matchEnd, ps) {
  let end = matchEnd;
  // Step over trailing quotes/escapes belonging to the call token (including `\"` inside `bash -c "..."`).
  while (end < text.length) {
    if (text[end] === '\\' && (text[end + 1] === '"' || text[end + 1] === "'")) { end += 2; continue; }
    if (text[end] === '"' || text[end] === "'" || text[end] === '\\' || text[end] === '`') { end += 1; continue; }
    break;
  }
  if (end < text.length && !/[\s<>)]/.test(text[end])) return null;
  // Check if the contiguous non-whitespace token to the left has balanced quotes (e.g. `"/usr/bin/acp-mcp-call"` or `'acp-mcp'-call`).
  let tokStart = matchStart;
  while (tokStart > 0 && !/[\s;&|<>(){}]/.test(text[tokStart - 1])) tokStart -= 1;
  // Do not treat an arbitrary word ending in `acp-mcp-call` (without path separator or quote/escape) as a match.
  if (tokStart < matchStart && !/[\/\\"'`]$/.test(text.slice(tokStart, matchStart)) && !/^[a-z]:/i.test(text.slice(tokStart, matchStart))) {
    // Allow `\` before a letter (e.g. `\acp-mcp-call`) or quotes/path prefixes; reject `fooacp-mcp-call`.
    if (/[\w.-]$/.test(text.slice(tokStart, matchStart))) return null;
  }
  let start = hasBalancedQuotes(text.slice(tokStart, end), ps) ? tokStart : matchStart;
  // Peel balanced parenthesized call wrappers like `('acp-mcp-call')` or `( ("$env:T3_ACP_MCP_CALL") )`.
  while (true) {
    let l = start - 1;
    while (l >= 0 && /\s/.test(text[l])) l -= 1;
    let r = end;
    while (r < text.length && /\s/.test(text[r])) r += 1;
    if (l >= 0 && text[l] === '(' && r < text.length && text[r] === ')') {
      start = l;
      end = r + 1;
    } else {
      break;
    }
  }
  if (end >= text.length || !/[\s<>]/.test(text[end])) return null;
  return { start, end };
}

/**
 * Unquotes a shell word that is strictly a literal JSON object for the given dialect (`ps`: PowerShell vs POSIX).
 * Returns the parsed plain object, or null if non-literal or not a JSON object.
 */
function parseShellJsonObject(word, ps) {
  if (typeof word !== 'string' || !word.length) return null;
  const parse = (text) => {
    try {
      const value = JSON.parse(text);
      return isObject(value) ? value : null;
    } catch {
      return null;
    }
  };
  if (ps) {
    // PowerShell: strictly one standalone `'...'` (with `''` -> `'`) or `"..."` (with `` `" `` / `""` -> `"`, literal `\`, no `$`).
    if (word.length < 2) return null;
    if (word[0] === "'" && word.at(-1) === "'") {
      const inner = word.slice(1, -1);
      return /^(?:[^']|'')*$/.test(inner) ? parse(inner.replace(/''/g, "'")) : null;
    }
    if (word[0] === '"' && word.at(-1) === '"') {
      let out = '';
      for (let i = 1; i < word.length - 1;) {
        const c = word[i];
        if (c === '$') return null;
        if (c === '`') {
          if (i + 1 < word.length - 1 && (word[i + 1] === '"' || word[i + 1] === '`')) {
            out += word[i + 1];
            i += 2;
          } else {
            return null;
          }
        } else if (c === '"') {
          if (i + 1 < word.length - 1 && word[i + 1] === '"') {
            out += '"';
            i += 2;
          } else {
            return null;
          }
        } else {
          out += c;
          i += 1;
        }
      }
      return parse(out);
    }
    return null;
  }
  // POSIX: single/double-quoted segments (plus `\'`), forbidding any `$` or `` ` `` inside `"..."`.
  let i = 0;
  let out = '';
  let sawQuote = false;
  while (i < word.length) {
    const ch = word[i];
    if (ch === "'") {
      sawQuote = true;
      const end = word.indexOf("'", i + 1);
      if (end < 0) return null;
      out += word.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      sawQuote = true;
      i += 1;
      let closed = false;
      while (i < word.length) {
        const c = word[i];
        if (c === '"') { closed = true; i += 1; break; }
        if (c === '$' || c === '`') return null;
        if (c === '\\' && i + 1 < word.length) {
          const next = word[i + 1];
          if (next === '$' || next === '`') return null;
          if (next === '"' || next === '\\') out += next;
          else out += `\\${next}`;
          i += 2;
        } else {
          out += c;
          i += 1;
        }
      }
      if (!closed) return null;
    } else if (ch === '\\' && i + 1 < word.length && word[i + 1] === "'") {
      out += "'";
      i += 2;
    } else {
      return null;
    }
  }
  return sawQuote ? parse(out) : null;
}

/** Unfolds line continuations for one shell dialect without merging lines across `#` or `<# ... #>` comments. */
function unfoldContinuations(command, ps) {
  let out = '';
  let quote = null;
  // Tracks both `$(...)` substitutions (`{ kind: 'subst', quote }`) and inner `(...)` (`{ kind: 'paren' }`).
  const parenStack = [];
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (!ps && ch === '\\' && i + 1 < command.length) {
        const m = command.slice(i).match(/^\\\r?\n/);
        if (m) { i += m[0].length - 1; continue; }
        out += ch + command[i + 1];
        i += 1;
      } else if (ps && ch === '`' && i + 1 < command.length) {
        out += ch + command[i + 1];
        i += 1;
      } else if (ch === '$' && command[i + 1] === '(') {
        parenStack.push({ kind: 'subst', quote });
        quote = null;
        out += '$(';
        i += 1;
      } else {
        out += ch;
        if (ch === '"') quote = null;
      }
    } else if (ps && ch === '<' && command[i + 1] === '#') {
      const end = command.indexOf('#>', i + 2);
      if (end < 0) { out += command.slice(i); break; }
      out += command.slice(i, end + 2);
      i = end + 1;
    } else if (ch === '#' && (out.length === 0 || /[\s;&|(){}]/.test(out.at(-1)))) {
      const nl = command.indexOf('\n', i + 1);
      if (nl < 0) { out += command.slice(i); break; }
      out += command.slice(i, nl + 1);
      i = nl;
    } else if (!ps && ch === '\\') {
      const m = command.slice(i).match(/^\\\r?\n/);
      if (m) { i += m[0].length - 1; continue; }
      out += ch;
      if (i + 1 < command.length) { out += command[i + 1]; i += 1; }
    } else if (ps && ch === '`') {
      const m = command.slice(i).match(/^`\r?\n/);
      if (m) { out += ' '; i += m[0].length - 1; continue; }
      out += ch;
      if (i + 1 < command.length) { out += command[i + 1]; i += 1; }
    } else if (ch === '$' && command[i + 1] === '(') {
      parenStack.push({ kind: 'subst', quote: null });
      out += '$(';
      i += 1;
    } else if (ch === '(') {
      parenStack.push({ kind: 'paren' });
      out += ch;
    } else if (ch === ')' && parenStack.length) {
      const top = parenStack.pop();
      if (top.kind === 'subst') quote = top.quote;
      out += ch;
    } else {
      if (ch === "'" || ch === '"') quote = ch;
      out += ch;
    }
  }
  return out;
}

/**
 * Scans `text` up to `end` tracking quotes, nested `$(...)`, comments, command boundaries, pipes, and open groups.
 * When `ps` is true, backtick escapes inside `"..."` and `<# ... #>` block comments are recognized.
 */
function scanShellPrefix(text, end, ps) {
  let quote = null;
  let quoteStart = -1;
  let cmdStart = 0;
  let pipeAt = -1;
  let prevStageStart = 0;
  let groups = [];
  const substStack = [];
  for (let i = 0; i < end; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (!ps && ch === '\\' && i + 1 < end) i += 1;
      else if (ps && ch === '`' && i + 1 < end) i += 1;
      else if (ch === '$' && text[i + 1] === '(') {
        substStack.push({ quote, quoteStart, cmdStart, pipeAt, prevStageStart, groups });
        quote = null;
        quoteStart = -1;
        cmdStart = i + 2;
        pipeAt = -1;
        prevStageStart = i + 2;
        groups = [];
        i += 1;
      } else if (ch === '"') quote = null;
    } else if (ps && ch === '<' && text[i + 1] === '#') {
      const close = text.indexOf('#>', i + 2);
      if (close < 0 || close + 1 >= end) break;
      i = close + 1;
    } else if (ch === '#' && (i === 0 || /[\s;&|(){}]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i + 1);
      if (nl < 0 || nl >= end) break;
      i = nl;
      cmdStart = i + 1;
      pipeAt = -1;
      prevStageStart = i + 1;
    } else if (!ps && ch === '\\' && i + 1 < end) {
      i += 1;
    } else if (ps && ch === '`' && i + 1 < end) {
      i += 1;
    } else if (ch === '$' && text[i + 1] === '(') {
      substStack.push({ quote: null, quoteStart: -1, cmdStart, pipeAt, prevStageStart, groups });
      cmdStart = i + 2;
      pipeAt = -1;
      prevStageStart = i + 2;
      groups = [];
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      quoteStart = i;
    } else if (ch === '(' || ch === '{') {
      groups.push({ close: ch === '(' ? ')' : '}', cmdStart, pipeAt, prevStageStart });
      cmdStart = i + 1;
    } else if (ch === ')' || ch === '}') {
      if (groups.at(-1)?.close === ch) {
        const frame = groups.pop();
        cmdStart = frame.cmdStart;
        pipeAt = frame.pipeAt;
        prevStageStart = frame.prevStageStart;
      } else if (ch === ')' && substStack.length) {
        ({ quote, quoteStart, cmdStart, pipeAt, prevStageStart, groups } = substStack.pop());
      }
    } else if (ch === ';' || ch === '\n') {
      cmdStart = i + 1;
      pipeAt = -1;
      prevStageStart = i + 1;
    } else if (ch === '&') {
      if (text[i + 1] === '&') {
        cmdStart = i + 2;
        pipeAt = -1;
        prevStageStart = i + 2;
        i += 1;
      } else {
        if (!ps || text.slice(cmdStart, i).trim() !== '') {
          pipeAt = -1;
          prevStageStart = i + 1;
        }
        cmdStart = i + 1;
      }
    } else if (ch === '|') {
      if (text[i + 1] === '|') {
        cmdStart = i + 2;
        pipeAt = -1;
        prevStageStart = i + 2;
        i += 1;
      } else {
        prevStageStart = cmdStart;
        pipeAt = i;
        cmdStart = i + 1;
      }
    }
  }
  return { quote, quoteStart, cmdStart, pipeAt, prevStageStart, groups: groups.map((g) => g.close) };
}

/** True when any unquoted stdin redirect (file, heredoc, or here-string) appears in `segment`. */
function segmentHasStdinRedirect(segment, ps) {
  const tokens = ps ? ACP_SHELL_TOKENS_PS : ACP_SHELL_TOKENS_POSIX;
  for (const [, redirect] of segment.matchAll(tokens)) {
    if (redirect && STDIN_ANY_REDIR_RE.test(redirect)) return true;
  }
  return false;
}

/** True when trailing redirections immediately attached to a closing `)`/`}` contain a stdin redirect (skipping balanced `$(...)`). */
function trailingGroupHasStdinRedirect(text, startIdx, ps) {
  let quote = null;
  const substStack = [];
  let parenDepth = 0;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (!ps && ch === '\\' && i + 1 < text.length) i += 1;
      else if (ps && ch === '`' && i + 1 < text.length) i += 1;
      else if (ch === '$' && text[i + 1] === '(') {
        substStack.push({ quote, parenDepth });
        quote = null;
        parenDepth = 0;
        i += 1;
      } else if (ch === '"') quote = null;
    } else if (ps && ch === '<' && text[i + 1] === '#') {
      const close = text.indexOf('#>', i + 2);
      if (close < 0) break;
      i = close + 1;
    } else if (ch === '#' && (i === startIdx || /[\s;&|(){}]/.test(text[i - 1]))) {
      break;
    } else if (!ps && ch === '\\' && i + 1 < text.length) {
      i += 1;
    } else if (ps && ch === '`' && i + 1 < text.length) {
      i += 1;
    } else if (ch === '$' && text[i + 1] === '(') {
      substStack.push({ quote: null, parenDepth });
      parenDepth = 0;
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      else if (substStack.length) ({ quote, parenDepth } = substStack.pop());
      else break;
    } else if (substStack.length || parenDepth > 0) {
      continue;
    } else if (ch === '>' && (text[i + 1] === '&' || text[i + 1] === '|')) {
      i += 1;
    } else if (ch === '&' && text[i + 1] === '>') {
      i += 1;
    } else if (ch === ';' || ch === '\n' || ch === '&' || ch === '|' || ch === '}') {
      break;
    } else if (ch === '<' || (ch === '0' && /^0*</.test(text.slice(i)))) {
      const m = text.slice(i).match(/^(\d*(?:<<<|<<-?|<))/);
      if (m && STDIN_ANY_REDIR_RE.test(m[1])) return true;
    }
  }
  return false;
}

/** True when any enclosing `(...)` or `{...}` group around `fromIndex` has a trailing stdin redirect. */
function enclosingGroupRedirectsStdin(text, fromIndex, openGroups, ps) {
  if (!openGroups.length) return false;
  let stack = [...openGroups];
  const substStack = [];
  let quote = null;
  for (let i = fromIndex; i < text.length && (stack.length || substStack.length); i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (!ps && ch === '\\' && i + 1 < text.length) i += 1;
      else if (ps && ch === '`' && i + 1 < text.length) i += 1;
      else if (ch === '$' && text[i + 1] === '(') {
        substStack.push({ quote, stack });
        quote = null;
        stack = [];
        i += 1;
      } else if (ch === '"') quote = null;
    } else if (ps && ch === '<' && text[i + 1] === '#') {
      const close = text.indexOf('#>', i + 2);
      if (close < 0) break;
      i = close + 1;
    } else if (ch === '#' && (i === 0 || /[\s;&|(){}]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i + 1);
      if (nl < 0) break;
      i = nl;
    } else if (!ps && ch === '\\' && i + 1 < text.length) {
      i += 1;
    } else if (ps && ch === '`' && i + 1 < text.length) {
      i += 1;
    } else if (ch === '$' && text[i + 1] === '(') {
      substStack.push({ quote: null, stack });
      stack = [];
      i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(' || ch === '{') {
      stack.push(ch === '(' ? ')' : '}');
    } else if (ch === ')' || ch === '}') {
      if (stack.at(-1) === ch) {
        stack.pop();
        if (!substStack.length && trailingGroupHasStdinRedirect(text, i + 1, ps)) return true;
      } else if (ch === ')' && substStack.length) {
        ({ quote, stack } = substStack.pop());
      }
    }
  }
  return false;
}

/** Extracts the literal JSON argument from the pipeline producer stage feeding `prefix`, or null. */
function extractPipedLiteral(text, prefix, ps) {
  if (prefix.pipeAt < 0) return null;
  const producer = text.slice(prefix.prevStageStart, prefix.pipeAt).trim();
  const tokens = ps ? ACP_SHELL_TOKENS_PS : ACP_SHELL_TOKENS_POSIX;
  const words = [];
  for (const [, redirect, separator, word] of producer.matchAll(tokens)) {
    if (redirect || separator) return null;
    if (word) words.push(word);
  }
  if (!words.length) return null;
  if (words.length === 1) return words[0];
  const cmd = unquotePlain(words[0]).toLowerCase();
  if (cmd === 'echo' || cmd === 'write-output') {
    const rest = words.slice(1).filter((w) => !/^-(?:n|e|E|-)$/.test(w));
    return rest.length === 1 ? rest[0] : null;
  }
  if (cmd === 'printf') {
    const rest = words.slice(1);
    if (rest.length === 1) return rest[0];
    if (rest.length === 2 && /^%s(?:\\n)?$/.test(unquotePlain(rest[0]))) return rest[1];
  }
  return null;
}

function delegateBlock(tool, input) {
  const targetInput = prop(input, 'target');
  if (targetInput !== undefined && !isObject(targetInput)) {
    return `Blocked by safety hook: target of '${tool}' is not an object.`;
  }
  // Legacy top-level fields and T3's nested `target` are both checked, so neither can mask the other.
  // A call without a model is allowed (as the PowerShell script does); only provider cooldowns apply to it.
  const refs = [input, targetInput];
  const field = (name) => refs.map((ref) => str(prop(ref, name))).filter(Boolean);
  const models = [...new Set([...field('model'), ...refs.flatMap(optionModels)])];
  const providers = ['provider', 'providerInstanceId', 'driverKind'].flatMap(field);
  const configDir = configDirOf(import.meta.url);
  const config = loadConfig(configDir);
  if (!config.allowFastModes && fastModeRequested(input)) {
    return 'Blocked by fast-mode hook: fast/priority service modes are disabled (config "allowFastModes").';
  }
  if (!models.length && !providers.length) return null;
  if (models.length) {
    const groups = effectiveAllowlist(config);
    const allowed = groups.flatMap(([, names]) => names);
    const known = new Set(allowed.flatMap((name) => [...modelKeys(name)]));
    const knownByProvider = new Map();
    for (const [group, names] of groups) {
      const provider = canonicalProvider(group);
      if (!provider) continue;
      const set = knownByProvider.get(provider) ?? new Set();
      for (const name of names) for (const key of modelKeys(name)) set.add(key);
      knownByProvider.set(provider, set);
    }
    const allCanonical = groups.length > 0 && groups.every(([group]) => canonicalProvider(group) !== null);
    const { data: availability } = readAvailability(path.join(configDir, AVAILABILITY_FILE));
    for (const model of models) {
      const reason = modelBlock(model, { providers, config, availability, allowed, known, knownByProvider, allCanonical });
      if (reason) return reason;
    }
  }
  return cooldownBlock(configDir, models, providers, config);
}

function toolCallBlock(tool, input, depth = 0) {
  if (depth > 4) return `Blocked by safety hook: nested '${tool}' depth exceeded.`;
  const innerName = str(prop(input, 'name'));
  const isDelegate = /delegate_task/i.test(innerName);
  const isNested = TOOL_CALL_RE.test(innerName);
  if (!isDelegate && !isNested) return null;
  const rawArgs = prop(input, 'arguments');
  if (rawArgs !== undefined && !isObject(rawArgs)) {
    return `Blocked by safety hook: arguments of '${tool}' for '${innerName}' is not an object.`;
  }
  return isDelegate ? delegateBlock(innerName, rawArgs ?? {}) : toolCallBlock(innerName, rawArgs ?? {}, depth + 1);
}

/** Guards `acp-mcp-call` and `T3_ACP_MCP_CALL` invocations under one shell dialect (POSIX or PowerShell). */
function acpDialectBlock(command, ps, posixCleanInline = new Set()) {
  const text = unfoldContinuations(command, ps);
  const callRe = ps ? ACP_CORE_PS : ACP_CORE_POSIX;
  const calls = [...text.matchAll(callRe)];
  if (!calls.length) return null;
  if (calls.length * text.length > SCAN_LIMIT) {
    return 'Blocked by safety hook: command is too complex to verify acp-mcp-call safely.';
  }
  const tokens = ps ? ACP_SHELL_TOKENS_PS : ACP_SHELL_TOKENS_POSIX;
  const noDesync = text === command && !/[$`<#]/.test(command);
  for (const hit of calls) {
    const bounds = expandCallBounds(text, hit.index, hit.index + hit[0].length, ps);
    if (!bounds) continue;
    const prefix = scanShellPrefix(text, bounds.start, ps);
    if (prefix.quote !== null) {
      const insideDoubleSubst = prefix.quote === '"' && /\$\(|`/.test(text.slice(prefix.quoteStart + 1, bounds.start));
      const ownerPrefix = scanShellPrefix(text, prefix.quoteStart, ps);
      const owner = text.slice(ownerPrefix.cmdStart, prefix.quoteStart);
      if (!insideDoubleSubst && !isShellRunnerPrefix(owner)) continue;
    }
    const rest = text.slice(bounds.end);
    const args = [];
    let redirected = null;
    let hereString = null;
    let hasStdinFileRedirect = segmentHasStdinRedirect(text.slice(prefix.cmdStart, bounds.start), ps)
      || enclosingGroupRedirectsStdin(text, bounds.end, prefix.groups, ps);
    let hasDynamicArg = false;
    let sawOtherRedirect = false;
    for (const [, redirect, separator, word] of rest.matchAll(tokens)) {
      if (separator) {
        if (separator === '(' || separator === '`') hasDynamicArg = true;
        break;
      }
      if (word?.startsWith('#')) break;
      if (word) {
        if (redirected && STDIN_HERESTR_RE.test(redirected)) hereString = word;
        else if (!redirected) args.push(word);
        redirected = null;
      } else if (redirect) {
        redirected = redirect;
        if (STDIN_FILE_REDIR_RE.test(redirect)) {
          hasStdinFileRedirect = true;
          hereString = null;
        } else if (!STDIN_HERESTR_RE.test(redirect)) {
          sawOtherRedirect = true;
        }
      }
    }
    if (!args.length) continue;
    const toolArg = args[0].replace(/["'\\`]/g, '');
    const isDelegate = /delegate_task$/i.test(toolArg);
    const isWrapper = TOOL_CALL_RE.test(toolArg);
    if (!isDelegate && !isWrapper) continue;
    let rawPayload = null;
    if (!hasDynamicArg) {
      const second = args[1];
      if (second !== undefined && unquotePlain(second) !== '-') {
        rawPayload = second;
      } else if (!hasStdinFileRedirect && prefix.quote === null) {
        rawPayload = hereString ?? extractPipedLiteral(text, prefix, ps);
      }
    }
    const parsed = rawPayload ? parseShellJsonObject(rawPayload, ps) : null;
    if (!parsed) {
      // Valid POSIX `"{\"model\":...}"` inline JSON on `acp-mcp-call` with identical offsets & no `$`/`<`/`#`/`` ` `` already passed POSIX checks.
      if (ps && noDesync && prefix.quote === null && posixCleanInline.has(bounds.start)) continue;
      return `Blocked by safety hook: acp-mcp-call '${toolArg}' payload must be a literal JSON object.`;
    }
    const reason = isDelegate ? delegateBlock(toolArg, parsed) : toolCallBlock(toolArg, parsed);
    if (reason) return reason;
    if (!ps && noDesync && prefix.quote === null && args.length === 2
      && STRICT_POSIX_DOUBLE_JSON.test(args[1]) && !hasDynamicArg && !hasStdinFileRedirect && !sawOtherRedirect) {
      posixCleanInline.add(bounds.start);
    }
  }
  return null;
}

/** Guards `acp-mcp-call` and `T3_ACP_MCP_CALL` shell invocations under both POSIX and PowerShell parsing rules. */
function acpBashBlock(command) {
  const posixCleanInline = new Set();
  return acpDialectBlock(command, false, posixCleanInline) ?? acpDialectBlock(command, true, posixCleanInline);
}

function shellCommandBlock(command) {
  const gitReason = gitCommandBlock(command);
  if (gitReason) return gitReason;
  if (removesProtected(command)) {
    return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
  }
  const remoteReason = remoteShellExecBlock(command);
  if (remoteReason) return remoteReason;
  const writeReason = shellSensitiveWriteBlock(command);
  if (writeReason) return writeReason;
  return acpBashBlock(command);
}

const DEFAULT_GUARD_LOG_MAX_BYTES = 512 * 1024;
const SECRET_VALUE_RE = /\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[0-9A-Za-z-]{8,})\b|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|-----BEGIN [A-Z ]+PRIVATE KEY-----/gi;
const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@"'`]*):([^@\s"'`]+)@/gi;
const SENSITIVE_ASSIGN_RE = /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASS(?:WORD|WD)?|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|DSN|CONN(?:ECTION)?_?(?:STR|STRING|URL|URI)?|(?:DATABASE|DB|REDIS|MONGO|POSTGRES|MYSQL|AMQP)_?(?:URL|URI|DSN)|JWT|COOKIE|SESSION)[A-Z0-9_]*)\s*=\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|()]+)/gi;

const cleanLogText = (value, max = 120) => String(value ?? '')
  .replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
  .replace(URL_CREDENTIAL_RE, '$1:[REDACTED]@')
  .replace(SECRET_VALUE_RE, '[REDACTED]')
  .replace(SENSITIVE_ASSIGN_RE, '$1=[REDACTED]')
  .trim()
  .slice(0, max);

/** Resolves a regular file directly inside `configDir` without following symlinks. Returns null if unsafe. */
function safeConfigFile(configDir, name) {
  try {
    const rootStat = fs.lstatSync(configDir, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    const realRoot = fs.realpathSync(configDir);
    const file = path.join(realRoot, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || fs.realpathSync(file) !== file)) return null;
    return file;
  } catch {
    return null;
  }
}

/** Records a lightweight, symlink-safe heartbeat timestamp when PreToolUse / PreSkillShellCommand fires. Never throws. */
function recordGuardSeen(configDir, event) {
  try {
    const file = safeConfigFile(configDir, GUARD_SEEN_FILE);
    if (!file) return;
    const body = `${JSON.stringify({
      schemaVersion: 1,
      lastSeenAt: new Date().toISOString(),
      hook: 'pre-tool-use',
      event,
    })}\n`;
    writeFileAtomic(file, body);
  } catch {
    // Observability must never fail or block the tool call.
  }
}

/** Derives a short rule category from the block reason string. */
function classifyRule(reason) {
  const lower = String(reason ?? '').toLowerCase();
  if (lower.includes('exceeded') && lower.includes('bytes')) return 'payload-limit';
  if (lower.includes('tool_input') || lower.includes('target of') || lower.includes('arguments of')) return 'invalid-shape';
  if (lower.includes('secret/credential')) return 'secret-file';
  if (lower.includes('shell write to secret') || lower.includes('staging secret file')) return 'env-shell-write';
  if (lower.includes('net-new lint/type suppression')) return 'suppression';
  if (lower.includes('git internal/config') || lower.includes('dangerous git config') || lower.includes('git_config_')) return 'git-tamper';
  if (lower.includes('remote shell execution')) return 'remote-shell';
  if (lower.includes('destructive command')) return 'destructive-command';
  if (lower.includes('acp-mcp-call')) return 'acp-delegate';
  if (lower.includes('fast-mode')) return 'fast-mode';
  if (lower.includes('cooldown')) return 'cooldown';
  if (lower.includes('availability')) return 'availability';
  if (lower.includes('plan hook')) return 'plan-restricted';
  if (lower.includes('allowlist')) return 'allowlist';
  return 'safety';
}

/** Produces a secret-safe snippet for the block log (never logs file contents, `.env` write payloads, or delegate prompts). */
function safeBlockSnippet(payload, rule, reason) {
  if (!isObject(payload) || rule === 'payload-limit' || rule === 'invalid-shape') return '';
  // Never log arbitrary shell write bodies targeting `.env` (any variable value could be a secret); log only the target path.
  if (rule === 'env-shell-write') {
    const targetMatch = String(reason ?? '').match(/'([^']+)'/);
    return targetMatch ? cleanLogText(targetMatch[1], 120) : '[redacted]';
  }
  const eventName = str(prop(payload, 'hook_event_name'));
  const tool = str(prop(payload, 'tool_name'));
  const input = prop(payload, 'tool_input');
  if (same(eventName, 'PreSkillShellCommand')) {
    const cmd = str(prop(payload, 'command') ?? (isObject(input) ? prop(input, 'command') : ''));
    return cleanLogText(cmd, 120);
  }
  if (!isObject(input)) return '';
  if (['edit', 'write', 'multiedit'].includes(tool.toLowerCase())) {
    return cleanLogText(str(prop(input, 'file_path')), 120);
  }
  if (same(tool, 'bash')) {
    return cleanLogText(str(prop(input, 'command')), 120);
  }
  if (/delegate_task/i.test(tool) || TOOL_CALL_RE.test(tool)) {
    const target = isObject(prop(input, 'target')) ? prop(input, 'target') : (isObject(prop(input, 'arguments')) ? prop(input, 'arguments') : input);
    const nested = isObject(prop(target, 'target')) ? prop(target, 'target') : target;
    const provider = str(prop(nested, 'provider') ?? prop(nested, 'providerInstanceId'));
    const model = str(prop(nested, 'model'));
    return cleanLogText([provider, model].filter(Boolean).join(':'), 120);
  }
  return '';
}

/** Appends one sanitized, secret-scrubbed block record to rotated `<configDir>/auto-build-guard.jsonl`. Never throws. */
function recordGuardBlock(configDir, { event, tool, reason, payload }) {
  try {
    const file = safeConfigFile(configDir, GUARD_LOG_FILE);
    const rotated = safeConfigFile(configDir, `${GUARD_LOG_FILE}.1`);
    if (!file || !rotated) return;
    const rule = classifyRule(reason);
    const snippet = safeBlockSnippet(payload, rule, reason);
    const entry = {
      ts: new Date().toISOString(),
      event: cleanLogText(event, 40),
      tool: cleanLogText(tool, 60) || undefined,
      rule,
      reason: cleanLogText(reason, 160),
      ...(snippet ? { snippet } : {}),
    };
    const line = `${JSON.stringify(entry)}\n`;
    let limit = DEFAULT_GUARD_LOG_MAX_BYTES;
    try {
      const cfg = loadConfig(configDir);
      if (Number.isInteger(cfg.telemetry?.maxBytes) && cfg.telemetry.maxBytes > 0) {
        limit = Math.min(cfg.telemetry.maxBytes, DEFAULT_GUARD_LOG_MAX_BYTES);
      }
    } catch {
      // Use default cap when config cannot be read.
    }
    withFileLock(file, (stillHeld) => {
      const lockedFile = safeConfigFile(configDir, GUARD_LOG_FILE);
      const lockedRotated = safeConfigFile(configDir, `${GUARD_LOG_FILE}.1`);
      if (!lockedFile || !lockedRotated || !stillHeld()) return;
      const size = fs.statSync(lockedFile, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + Buffer.byteLength(line) > limit) {
        try {
          retryBusy(() => fs.renameSync(lockedFile, lockedRotated));
        } catch {
          // Best-effort rotation; still append below.
        }
      }
      if (!stillHeld()) return;
      retryBusy(() => fs.appendFileSync(lockedFile, line));
    }, { timeoutMs: 500 });
  } catch {
    // Logging must never prevent or alter the guard block.
  }
}

function blockReason(payload) {
  const eventName = str(prop(payload, 'hook_event_name'));
  if (same(eventName, 'PreSkillShellCommand')) {
    const input = prop(payload, 'tool_input');
    if (input !== undefined && !isObject(input)) {
      return "Blocked by safety hook: tool_input of 'PreSkillShellCommand' is not an object.";
    }
    const command = str(prop(payload, 'command') ?? (isObject(input) ? prop(input, 'command') : undefined));
    if (!command) return null;
    return shellCommandBlock(command);
  }
  const problem = payloadProblem(payload);
  if (problem) return `Blocked by safety hook: ${problem}.`;
  const tool = str(prop(payload, 'tool_name'));
  // Fast path: no other tool is guarded, so none of them reads a file.
  if (!/^(edit|write|multiedit|bash)$|delegate_task|(?:^|[_:])tool_call$/i.test(tool)) return null;
  const input = prop(payload, 'tool_input');

  if (['edit', 'write', 'multiedit'].includes(tool.toLowerCase())) {
    const file = str(prop(input, 'file_path'));
    if (isSecretFilePath(file)) {
      return `Blocked by safety hook: modifying secret/credential file '${file}' is prohibited.`;
    }
    if (isGitInternalOrConfigPath(file)) {
      return `Blocked by safety hook: modifying git internal/config file '${file}' is prohibited.`;
    }
    const suppressReason = suppressionBlock(tool, input, file, str(prop(payload, 'cwd')) || undefined);
    if (suppressReason) return suppressReason;
  }

  if (same(tool, 'bash')) {
    const command = str(prop(input, 'command'));
    const shellReason = shellCommandBlock(command);
    if (shellReason) return shellReason;
  }

  if (/delegate_task/i.test(tool)) return delegateBlock(tool, input);
  if (TOOL_CALL_RE.test(tool)) return toolCallBlock(tool, input);
  return null;
}

try {
  const configDir = configDirOf(import.meta.url);
  let payload;
  try {
    payload = await readPayload({ throwOnLimit: true });
  } catch (error) {
    if (error?.code === 'EPAYLOAD_TOO_LARGE') {
      const reason = `Blocked by safety hook: hook input exceeded ${MAX_PAYLOAD_BYTES} bytes.`;
      recordGuardSeen(configDir, 'PreToolUse');
      recordGuardBlock(configDir, { event: 'PreToolUse', tool: '', reason, payload: null });
      process.exitCode = 2;
      process.stderr.write(`${reason}\n`);
      payload = undefined;
    } else {
      throw error;
    }
  }
  if (payload !== undefined) {
    const eventName = same(str(prop(payload, 'hook_event_name')), 'PreSkillShellCommand')
      ? 'PreSkillShellCommand'
      : 'PreToolUse';
    if (payload !== null) recordGuardSeen(configDir, eventName);
    const reason = blockReason(payload);
    if (reason) {
      recordGuardBlock(configDir, {
        event: eventName,
        tool: str(prop(payload, 'tool_name')) || (eventName === 'PreSkillShellCommand' ? 'PreSkillShellCommand' : ''),
        reason,
        payload,
      });
      // exitCode (not process.exit) lets stderr flush before the process ends.
      process.exitCode = 2;
      process.stderr.write(`${reason}\n`);
    }
  }
} catch (error) {
  warn(`pre-tool-use failed (${error.message})`);
}
