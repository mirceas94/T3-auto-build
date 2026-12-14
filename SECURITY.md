# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 3.x | Yes |
| 2.x and older | No, including security fixes. Upgrade, then run `t3-auto-build upgrade` |

## Reporting a vulnerability

Report privately, and only through
[GitHub security advisories](https://github.com/mirceas94/T3-auto-build/security/advisories/new).
Do not open a public issue or pull request for a vulnerability.

Include the version, operating system, Node version and steps to reproduce. Remove tokens, keys and
personal paths first.

## Threat model

The `PreToolUse` hook is a safety net against common mistakes by a coding agent. It is **not a
sandbox** and does not stop a deliberate attempt to get around it. Run untrusted work in an isolated
environment with limited permissions.

The guards apply only when the hooks are installed and wired into `settings.json` (the `full` and
`auto-build` modules).

### What the guards block

| Guard | Tools | Blocked |
|---|---|---|
| Secret files & `.env` templates | `Edit`, `Write`, `MultiEdit` | A `file_path` for real `.env` or `.env.*` (safe templates `.env.example`, `.env.sample`, `.env.template`, `.env.defaults`, `.env.dist` are allowed), ending in `.pem`, `.key`, `.p12` or `.pfx`, or containing `id_rsa` or `id_ed25519`. An NTFS stream suffix (`:stream`, `::$DATA`) is ignored when matching |
| Net-new suppressions | `Edit`, `Write`, `MultiEdit` | Edits to source files (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.vue`, `.svelte`, `.css`, `.scss`) that increase the count of comment suppressions (`eslint-disable*`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `biome-ignore*`). Pre-existing suppressions left unchanged are allowed |
| Git internal/config tamper | `Edit`, `Write`, `MultiEdit`, `Bash`, `PreSkillShellCommand` | Writes into `.git/` (except `.git/info/exclude`) or `~/.gitconfig` / `.config/git/config`, plus dangerous `git -c` / `git config` / `GIT_CONFIG_*` execution keys (`core.hooksPath` outside the repo, non-disabled `core.fsmonitor`/`diff.external`, `core.sshCommand`, `filter.*.clean/smudge/process`, `!` shell aliases, and non-`/dev/null` `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`) |
| Destructive Git & `.env` staging | `Bash`, `PreSkillShellCommand` | `git push` with `-f`, `--force`, `--mirror`, or `+ref` refspec; `git reset --hard`; `git clean -f`/`--force` (unless `--dry-run`/`-n`); `git checkout -- .` / `git checkout .`; `git restore .` (allowing `git restore --staged` / `-S` alone); and `git add` targeting real `.env` files |
| Shell `.env` writes & remote pipes | `Bash`, `PreSkillShellCommand` | Shell writes (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, `dd of=`, PowerShell write cmdlets) targeting real `.env` files, and remote downloads (`curl`, `wget`, `iwr`, `irm`, `Invoke-WebRequest`, `Invoke-RestMethod`) piped or substituted into a shell or `iex`/`Invoke-Expression` |
| Recursive deletion | `Bash`, `PreSkillShellCommand` | A recursive `rm` or PowerShell recursive removal (`Remove-Item`, `ri`, `rd`, `rmdir`, `del`, `erase` with `-Recurse` / `-r`) aimed at an absolute, drive or home path (`~`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, `C:\`), a command substitution, a brace list such as `{a,b}`, a bare variable, the current directory (`.`), `*`, a `..` or `.git` segment, or a dot-file glob. A command too costly to scan is also blocked |
| Speed modes | `delegate_task`, `tool_call`, `Bash` (ACP) | A fast or priority mode, unless the config sets `allowFastModes` |
| Provider conflicts | `delegate_task`, `tool_call`, `Bash` (ACP) | Two different known providers, or a model on a provider that does not host it |
| Retired models | `delegate_task`, `tool_call`, `Bash` (ACP) | A retired model, whatever the config allows |
| Delegate models | `delegate_task`, `tool_call`, `Bash` (ACP) | A banned or non-allowlisted model. The `model` option is validated |
| Delegate target & wrapper | `delegate_task`, `tool_call`, `Bash` (ACP) | A `target` that is not an object, a `tool_call` wrapping `delegate_task` whose `arguments` is not an object, or an `acp-mcp-call` / `T3_ACP_MCP_CALL` shell call targeting `delegate_task` or `tool_call` whose payload is not a literal JSON object |
| Plan and availability | `delegate_task`, `tool_call`, `Bash` (ACP) | A model the config lists as plan-restricted, or an unexpired `plan-restricted` or `unavailable` availability entry |
| Cooldowns | `delegate_task`, `tool_call`, `Bash` (ACP) | A model, provider or model pool with an active cooldown |
| Input shape | Any hooked tool | Parsed input that names a tool but whose `tool_input` is present and not an object |
| Payload size | Any hooked tool | Hook stdin over 8 MiB |

The model and provider fields (`model`; `provider`, `providerInstanceId`, `driverKind`) are read from the
top level of the tool input and from `target`. Deferred `tool_call` (`tool_call`, `mcp__.*__tool_call`)
calls whose `name` targets `delegate_task` (including nested `tool_call` wrappers), and `Bash` calls
invoking `acp-mcp-call` or `T3_ACP_MCP_CALL` for `delegate_task` or `tool_call`, are unwrapped and
checked through the same pipeline.

### Speed-mode guard

The hook scans the whole `delegate_task` input, up to 6 levels deep, including `{ id, value }` option
pairs. It blocks a key containing `fast`, `speed` or `serviceTier` (case and punctuation ignored) whose
value is `true`, `fast`, `ultrafast` or `priority`. Only `allowFastModes: true` in a v2 or v3 config turns it
off. It applies even when the call names no model.

### Provider resolution and cooldowns

- With no known provider named, a model resolves to its native provider (`claude-*` to Claude, `gpt-*`
  to Codex, `gemini-*` to Antigravity). An unknown provider alias does not change that, so it cannot
  bypass a `provider:claude` lock.
- A model is cross-hosted only when the call names the hosting provider explicitly **and** the config's
  `models` list declares that model on it. Naming a provider that does not host the model is blocked.
- A quota burst lock (`tier:<p>:<pool>`) lasts `quota.burstLockMs` (default 5 minutes). `0` writes none.
- A live quota read (`preflight`, `quota check`) lifts a threshold lock it wrote itself once every window
  read for that key is above `quota.minRemainingPct`. It never lifts manual, probe or burst locks.
- A `provider:claude` lock does not cover a declared Antigravity-hosted Claude model, which spends
  Antigravity quota. Lock it with `provider:antigravity`, `tier:antigravity:third-party-claude` or a
  model key.

### Retired models

Retired models are a hard ban built into the hooks (`RETIRED_MODELS` in `hooks/_catalog.mjs`). A config
or `catalog.overrides.json` can add to the list but cannot shrink it, and allowlisting a retired model
does not enable it.

### Catalog overrides

`<config dir>/catalog.overrides.json` is read for `schemaVersion: 3` configs unless the config sets
`"catalogOverrides": false`. Only `models`, `retiredModels` and `aliases` are accepted. The invariants:

- It cannot un-retire a built-in retired model. Its `retiredModels` only add bans.
- An alias cannot spoof model or provider identity: it cannot link names of two providers or two
  built-in models. It also cannot involve a retired model or form a cycle.
- A `models` entry for a retired model is rejected. One that puts a model on a provider other than its
  native one needs an explicit `"crossHosted": true`. Valid `models` entries (with optional `bands` and
  `effort`) are applied across `loadConfig()`, ladders, `preflight`, `check-models`, `sync-models`,
  `auto-build-runtime.json` (tracked via content SHA-256 `overridesHash`), and `SKILL.md` rendering,
  inheriting omitted `pool`/`scarceQuota`/`family`/`version` from existing/built-in models, keeping
  `scarceQuota` / `crossHosted` models in overflow placement, and skipping banned or retired models.
- Symlinked `catalog.overrides.json` files (or paths resolving outside `<config dir>`) are refused.
- An alias never replaces a `modelIds` entry already in the config.
- Any validation error drops the whole file except a well-formed `retiredModels` list, with a warning.

### Repository policy (`.claude/auto-build-policy.json`)

An optional per-repository `<project>/.claude/auto-build-policy.json` is strictly declarative and
**tightening-only**:

- Allowed keys are `minLevel` (`L1`, `L2`, `L3`), `maxParallelBuilders` (integer `1..6`, applied as
  `Math.min(globalMax, policyMax)`), `strictPaths` (relative path globs forcing `L3`), and
  `requireDualAudit` (boolean blocking `--no-audit` in `preflight`, including in resumed `--resume`
  / `--resume <id>` state before swapping saved runs). Any unknown key or invalid value
  is rejected fail-closed by `preflight` and `doctor`.
- It never executes commands, never modifies allowlists, models, or retired/banned lists, and never
  relaxes user flags (`--fast`, `--no-audit`, `--no-tests`, `allowFastModes`, `allowUsageCredits`).
- Symlinked `.claude` directories or `auto-build-policy.json` files (or files exceeding 64 KiB) are
  refused without following links outside the project.

### Fail-open behavior

- Empty or unparsable hook input, and unexpected errors inside the hook, allow the tool call.
- Input that parses but has an invalid shape (see "Input shape" above) is blocked.
- Hook stdin over 8 MiB: PreToolUse blocks the call; other hooks fail open.
- A missing or malformed availability file restricts nothing.
- An unreadable or non-JSON `catalog.overrides.json` is ignored with a warning, including the models it
  retires. The built-in retired list still applies.
- The `preflight` command does not fail open on locks: it stops on an unreadable cooldown file.
- An unreadable cooldown file, or an invalid cooldown entry, is ignored with a warning. Other valid
  entries still apply.
- An invalid or unreadable config does **not** disable the allowlist or the built-in retired-model ban:
  an invalid setting falls back to its default, and an unreadable file or an unknown `schemaVersion`
  falls back to the default config. Your own bans and plan restrictions in the discarded settings are
  **not** applied until you fix the file.
- A `delegate_task` call without a model skips every model check (conflict, retired, banned, plan,
  availability and allowlist). The speed-mode guard still applies, as do provider cooldowns when the
  call names a provider.

### Out of scope

Bypasses of the following kinds are known limits, not vulnerabilities:

- Obfuscated or indirect shell commands, including scripts that delete files.
- Non-`rm`/non-PowerShell removal commands such as `find -delete`, `xargs` feeding `rm`, and `cmd.exe` `/s` switches.
- Targets in variable paths with suffixes (such as `$DIR/sub`). Variables are not expanded; bare variable
  targets are blocked, while prefixed paths are recognized only for home directory variables such as `$HOME`
  and `%USERPROFILE%`.
- Targets assembled by quote splicing.
- Other destructive commands.
- Any other tool, including other shells, notebook edits, other MCP tools, and other ways to start an
  agent.
- Reading secret files, indirect writes through scripts or interpreters, or secret files with names not listed above.
- Speed modes requested under other key names or values, or nested deeper than the scan.
- Changes to the hooks, `settings.json`, the config, `catalog.overrides.json`, the cooldown file or the
  availability file by anyone who can write them. The guards do not protect these files.
- False positives, such as `echo rm -rf .` being blocked. Report these as normal bugs.

A documented guard that fails on a plain, direct form of what it claims to block is in scope.

## Credentials, network and telemetry

- t3-auto-build does not scrape tokens or credentials. It never opens provider credential files:
  provider detection only checks whether CLI binaries and provider config directories exist.
- `init` reads `settings.json` and, when it changes it, keeps `settings.json.bak`. The backup holds
  everything the original held, including any secret stored there.
- Nothing is sent anywhere: the package's own code opens no network connections. `trace record` and
  `finish` append to a local ledger, `<config dir>/auto-build-ledger.jsonl`, holding only time, level,
  shape, effort, step, provider, model, outcome, failover source and duration. Text is cut to 120
  characters, so do not put secrets in it. It rotates to `.1` at `telemetry.maxBytes` (default 1 MiB)
  under a file lock, `stats` aggregates across the rotated `.1` and current ledgers, `telemetry.enabled:
  false` disables recording, and the ledger is kept by `uninstall`.
- `pre-tool-use.mjs` also writes a local symlink-safe heartbeat (`<config dir>/auto-build-guard-seen.json`,
  removed on `uninstall`) and appends blocked calls to `<config dir>/auto-build-guard.jsonl` (rotated to `.1`
  at `min(telemetry.maxBytes, 512 KiB)` under a file lock, kept on `uninstall`). File contents and delegate
  prompts are never logged, and secret-like tokens and assignments are redacted before writing. Logging errors
  never affect hook exit codes. `PreSkillShellCommand` is wired in `settings.json` only when `claude --version`
  is `>= 2.1.332`.
- It runs official provider CLIs, which may use the network, for model probes (`sync-models`,
  `init --probe`, and `check-models` or `preflight` when the cache is stale or with `--refresh`; lock
  rechecks also probe), version checks (`check-models`, `preflight`, `doctor`). Quota reads (`quota check`,
  `preflight`, `status --refresh`) run `codex app-server`, `agy -p /usage` and, unless `quota.claudeUsage` is `false`,
  `claude -p /usage --no-session-persistence --safe-mode`; they run no login status check. Probes spend
  real quota. The installed `$auto-build` skill runs `preflight` before it delegates. Scarce-quota models are probed only with `--probe-scarce`.
- Those CLIs use their own stored login and inherit your environment. An API key variable may cause
  probes to be billed to the API.
- `check-models` and `preflight` also run any command listed under `discovery` in the config.
  Treat the config as executable: do not use one you did not write or review.
- `preflight`, `check-diff`, `audit-scope`, and `doctor --fix` run `git` in the project directory (passing
  `--no-pager -c core.quotepath=false -c core.fsmonitor=false -c diff.external= -c core.pager=cat`, plus
  `--relative --no-show-signature` for `git log` in `audit-scope`). `audit-scope` reads manifests as
  bounded text only without executing repo scripts or following symlinks outside `--path`/`cwd`. Hooks
  also run local tools found on global `PATH`: `git` in the project directory, and the formatters
  `biome`, `prettier`, `ruff`, `gofmt`, `rustfmt`, or `shfmt` on edited files (never `node_modules/.bin`).
  These tools can load project configuration, and some formatters load project plugins, so treat an
  untrusted repository accordingly.
- `preflight` (Step 0, with valid `--flags` and neither `--dry-run` nor `--audit`) appends
  `/.claude/auto-build-*` and `!/.claude/auto-build-policy.json` to the project's git `info/exclude`
  when not already present (keeping `.claude/auto-build-policy.json` trackable in git), and
  moves `.claude/auto-build-state.json` and `.claude/auto-build-plan.md` into `.claude/auto-build-saved/`
  and deletes saved runs past the newest 5. It refuses to act when `.claude` or that folder resolves
  outside the project (a committed link), accepts only the timestamp ids it generates, and replaces a
  link at a file it writes instead of writing through it. The plan, lessons and state files are project
  content: `preflight` prints them as data, cleaned of control characters.
- `status`, `policy` (`loadRepoPolicy`), `finish`, `check-plan`, `audit-report`, `runs`, and `lessons` all verify `.claude` and target files
  stay inside `cwd` without traversing symlinks/junctions. `audit-report` locks and atomically rotates
  `.claude/auto-build-audit.next.json` → `.json` / `.prev.json` using SHA-256 fingerprints, and
  `preflight` restricts `--live=<url>` to `http://` and `https://` URLs only.
