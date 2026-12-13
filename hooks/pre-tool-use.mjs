// PreToolUse guardrails. Exit 2 blocks the tool call; every blocked path writes its reason to stderr.
import path from 'node:path';
import { isLocked, readCooldowns } from './_quota.mjs';
import {
  AVAILABILITY_FILE, COOLDOWN_FILE, MAX_PAYLOAD_BYTES, canonicalProvider, configDirOf, effectiveAllowlist,
  fastModeRequested, isBanned, isObject, isPlanRestricted, isSupportedSchema, loadConfig, matchRetired, modelKeys,
  normalizeModel, payloadProblem, prop, readAvailability, readPayload, resolveTarget, restrictedBy, str, warn,
} from './_shared.mjs';

// (?=\n?$) mirrors .NET's "$", which also matches before a trailing newline.
const SECRET_PATHS = [/(^|[\\/]|^[a-z]:)\.env((?=\n?$)|\.)/i, /\.(pem|key|p12|pfx)(?=\n?$)/i, /id_rsa|id_ed25519/i];

const SCAN_LIMIT = 5e7;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** Removes an NTFS alternate data stream suffix (":stream" / "::$DATA") from the basename without breaking drive letters. */
function stripNtfsStream(file) {
  const match = file.match(/^(.*[/\\]|[a-z]:)([\s\S]*)$/i);
  const prefix = match ? match[1] : '';
  const base = match ? match[2] : file;
  return prefix + base.replace(/:[^\r\n]*/, '');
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

const GIT_GLOBAL_VALUE_OPTS = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
const GIT_PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

/** True when any git invocation in the command runs force push (flags, --mirror or +refspec) or reset --hard, even after global options. */
function isDestructiveGit(command) {
  const text = command.replace(/\\\r?\n/g, ' ');
  const calls = [...text.matchAll(/(?<![\w.-])git(?:\.exe)?["']?(?=[\s<>])/gi)];
  if (calls.length * text.length > SCAN_LIMIT) return true;
  return calls.some((hit) => {
    const rest = text.slice(hit.index + hit[0].length);
    return SHELL_TOKENS.some((tokens) => {
      let redirected = false;
      let skipNext = false;
      let sub = null;
      let options = true;
      for (const [, redirect, separator, word] of rest.matchAll(tokens)) {
        if (separator || word?.startsWith('#')) break;
        if (word && !redirected) {
          const arg = word.replace(/["']/g, '');
          if (skipNext) {
            skipNext = false;
          } else if (sub === null) {
            if (arg === '--') break;
            if (arg.startsWith('-')) {
              if (GIT_GLOBAL_VALUE_OPTS.has(arg.toLowerCase())) skipNext = true;
            } else {
              sub = arg.toLowerCase();
              if (sub !== 'push' && sub !== 'reset') break;
            }
          } else if (sub === 'reset') {
            if (options && arg === '--') options = false;
            else if (options && arg.toLowerCase() === '--hard') return true;
          } else if (sub === 'push') {
            if (options && arg === '--') options = false;
            else if (options && arg.startsWith('-')) {
              const lower = arg.toLowerCase();
              // --mirror force-updates and deletes remote refs, like --force.
              if (lower.startsWith('--force') || lower === '--mirror' || (!lower.startsWith('-o') && /^-[a-z0-9]*f/i.test(arg))) return true;
              if (GIT_PUSH_VALUE_OPTS.has(lower)) skipNext = true;
            } else if (/^\+\S/.test(arg)) {
              return true;
            }
          }
        }
        redirected = Boolean(redirect);
      }
      return false;
    });
  });
}

const PS_REMOVE_RE = /(?:(?<![\w.-])(?:[a-z0-9_.]*\\)?remove-item|(?<![\w./\\-])(?:ri|rd|rmdir|del|erase))["']?(?=[\s<>])/gi;
// Unambiguous PowerShell prefix of -Recurse (-r .. -recurse), excluding explicit :$false / :0.
const PS_RECURSE_RE = /^-(?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?)(?::(?:\$true|1))?$/i;
const PS_PATH_OPT_RE = /^-(?:p(?:a(?:t(?:h)?)?)?|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|lp|pspath)(?::(.*))?$/i;
const PS_NON_PATH_VALUE_OPTS = new Set([
  '-filter', '-include', '-exclude', '-stream', '-credential',
  '-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-ia',
  '-errorvariable', '-ev', '-warningvariable', '-wv', '-informationvariable', '-iv',
  '-outvariable', '-ov', '-outbuffer', '-ob', '-pipelinevariable', '-pv', '-progressaction',
]);

/** Strips PowerShell `<# ... #>` block comments only outside quotes and `#` line comments. */
function stripPsBlockComments(command) {
  let out = '';
  let quote = null;
  for (let i = 0; i < command.length;) {
    const ch = command[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'" && command[i + 1] === "'") {
        out += "'";
        i += 2;
      } else {
        if (ch === "'") quote = null;
        i += 1;
      }
    } else if (quote === '"') {
      if (ch === '`' && i + 1 < command.length) {
        out += ch + command[i + 1];
        i += 2;
      } else if (ch === '"' && command[i + 1] === '"') {
        out += '""';
        i += 2;
      } else {
        out += ch;
        if (ch === '"') quote = null;
        i += 1;
      }
    } else if (ch === '<' && command[i + 1] === '#') {
      const close = command.indexOf('#>', i + 2);
      out += ' ';
      i = close >= 0 ? close + 2 : command.length;
    } else if (ch === '#') {
      const nl = command.indexOf('\n', i);
      const end = nl >= 0 ? nl : command.length;
      out += command.slice(i, end);
      i = end;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
    } else if (ch === '`' && i + 1 < command.length) {
      out += ch + command[i + 1];
      i += 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const PS_REDIR_RE = /^\d*(?:&>>?|>>?&?|<+)/;

/**
 * Linear O(n) PowerShell argument tokenizer supporting arbitrary parenthesized nesting (`(((pwd)))`),
 * `${...}` braced variables, `@(...)` / `$(...)`, and both quote-aware and quote-ignoring passes.
 */
function tokenizePsArgs(rest, ignoreQuotes) {
  const out = [];
  let i = 0;
  const n = rest.length;
  while (i < n) {
    while (i < n && (rest[i] === ' ' || rest[i] === '\t' || rest[i] === '\r')) i += 1;
    if (i >= n) break;
    const ch = rest[i];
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

/** PowerShell targets also block parenthesized command substitutions like `(Get-Location)`, `(pwd).Path`, `(((pwd)))`. */
function isPsProtectedTarget(arg) {
  return /^\(/.test(arg) || isProtectedTarget(arg);
}

/**
 * Extracts target strings from a PowerShell path word (handling comma lists and `@(...)` array subexpressions).
 * Inside `@(...)`, PowerShell executes unquoted expressions/statements, so anything other than pure quoted
 * string literals is returned as `$()` (dangerous).
 */
function splitPsTargets(raw) {
  const text = raw.trim();
  if (text.startsWith('@(')) {
    if (!text.endsWith(')')) return ['$()'];
    const inner = text.slice(2, -1);
    const items = [];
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
        items.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (quote !== null) return ['$()'];
    if (cur.trim()) items.push(cur.trim());
    if (!items.length) return [];
    const targets = [];
    for (const item of items) {
      if (item.length >= 2 && item[0] === "'" && item.at(-1) === "'" && /^(?:[^']|'')*$/.test(item.slice(1, -1))) {
        targets.push(item.slice(1, -1).replace(/''/g, "'"));
      } else if (item.length >= 2 && item[0] === '"' && item.at(-1) === '"' && /^(?:`.|""|[^"`])*$/.test(item.slice(1, -1))) {
        targets.push(item.slice(1, -1));
      } else {
        // Unquoted command/expression inside `@(...)` (e.g. `@(pwd)`, `@('dist', Get-Location)`).
        return ['$()'];
      }
    }
    return targets.filter(Boolean);
  }

  const parts = [];
  let cur = '';
  let quote = null;
  let parenDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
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
  return parts
    .map((part) => part.trim().replace(/["']/g, ''))
    .filter(Boolean);
}

/** True when any PowerShell recursive removal (Remove-Item/ri/rd/rmdir/del/erase with -Recurse/-r) has a protected target. */
function removesProtectedPowerShell(command) {
  const text = stripPsBlockComments(command.replace(/`\r?\n/g, ' '));
  const removals = [...text.matchAll(PS_REMOVE_RE)];
  if (removals.length * text.length > SCAN_LIMIT) return true;
  return removals.some((hit) => {
    const rest = text.slice(hit.index + hit[0].length);
    return [false, true].some((ignoreQuotes) => {
      let redirected = false;
      let options = true;
      let skipNext = false;
      let expectPath = false;
      let recursive = false;
      let dangerous = false;
      for (const token of tokenizePsArgs(rest, ignoreQuotes)) {
        if (token.type === 'sep') break;
        if (token.type === 'word' && !redirected) {
          const word = token.text;
          const arg = word.replace(/["']/g, '');
          if (skipNext) {
            skipNext = false;
          } else if (expectPath) {
            expectPath = false;
            if (splitPsTargets(word).some(isPsProtectedTarget)) dangerous = true;
          } else if (options && arg === '--') {
            options = false;
          } else if (options && /^-./.test(arg)) {
            if (PS_RECURSE_RE.test(arg)) {
              recursive = true;
            } else {
              const pathMatch = word.match(PS_PATH_OPT_RE) ?? arg.match(PS_PATH_OPT_RE);
              if (pathMatch) {
                if (pathMatch[1] !== undefined) {
                  if (splitPsTargets(pathMatch[1]).some(isPsProtectedTarget)) dangerous = true;
                } else {
                  expectPath = true;
                }
              } else {
                const colon = arg.indexOf(':');
                const optName = (colon >= 0 ? arg.slice(0, colon) : arg).toLowerCase();
                if (colon < 0 && PS_NON_PATH_VALUE_OPTS.has(optName)) skipNext = true;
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

function blockReason(payload) {
  const problem = payloadProblem(payload);
  if (problem) return `Blocked by safety hook: ${problem}.`;
  const tool = str(prop(payload, 'tool_name'));
  // Fast path: no other tool is guarded, so none of them reads a file.
  if (!/^(edit|write|multiedit|bash)$|delegate_task|(?:^|[_:])tool_call$/i.test(tool)) return null;
  const input = prop(payload, 'tool_input');

  if (['edit', 'write', 'multiedit'].includes(tool.toLowerCase())) {
    const file = str(prop(input, 'file_path'));
    const stripped = stripNtfsStream(file);
    const candidates = stripped === file ? [file] : [file, stripped];
    if (candidates.some((candidate) => SECRET_PATHS.some((pattern) => pattern.test(candidate)))) {
      return `Blocked by safety hook: modifying secret/credential file '${file}' is prohibited.`;
    }
  }

  if (same(tool, 'bash')) {
    const command = str(prop(input, 'command'));
    if (isDestructiveGit(command) || removesProtected(command)) {
      return `Blocked by safety hook: destructive command '${command}' is prohibited.`;
    }
    const acpReason = acpBashBlock(command);
    if (acpReason) return acpReason;
  }

  if (/delegate_task/i.test(tool)) return delegateBlock(tool, input);
  if (TOOL_CALL_RE.test(tool)) return toolCallBlock(tool, input);
  return null;
}

try {
  let payload;
  try {
    payload = await readPayload({ throwOnLimit: true });
  } catch (error) {
    if (error?.code === 'EPAYLOAD_TOO_LARGE') {
      process.exitCode = 2;
      process.stderr.write(`Blocked by safety hook: hook input exceeded ${MAX_PAYLOAD_BYTES} bytes.\n`);
      payload = undefined;
    } else {
      throw error;
    }
  }
  if (payload !== undefined) {
    const reason = blockReason(payload);
    if (reason) {
      // exitCode (not process.exit) lets stderr flush before the process ends.
      process.exitCode = 2;
      process.stderr.write(`${reason}\n`);
    }
  }
} catch (error) {
  warn(`pre-tool-use failed (${error.message})`);
}
