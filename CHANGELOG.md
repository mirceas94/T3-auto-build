# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.4.0] - 2026-12-14

Version **3.4.0** strengthens built-in safety guardrails at zero LLM token cost, adds local guard observability in `doctor` and `status`, cuts prompt noise with path-scoped project lessons, and sharpens verification quality in `auto-build-rules.md` without adding a single byte to `SKILL.md`.

### Highlights

- **Deeper `PreToolUse` safety guards (0 LLM tokens):** automatically blocks net-new lint and type suppressions (`eslint-disable*`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `biome-ignore*`) while letting pre-existing suppressions pass unchanged; blocks destructive Git wipes (`git clean -f`, `git checkout -- .`, `git restore .`), `.git/` and `~/.gitconfig` tampering, dangerous Git config execution keys, and piped/substituted remote shell execution (`curl`/`wget`/`iwr`/`irm` → shell or `iex`).
- **Smarter `.env` protection:** safe committed templates (`.env.example`, `.env.sample`, `.env.template`, `.env.defaults`, `.env.dist`) can now be edited freely, while shell writes (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, PowerShell write cmdlets) and `git add` targeting real `.env` files are blocked.
- **Guard observability & `PreSkillShellCommand`:** hooks now record a local heartbeat and a secret-redacted, rotated block log. `t3-auto-build doctor` warns if hooks are wired but have never fired (for example, when a session still needs a restart), `t3-auto-build status` summarizes blocks over the last 7 days, and `init` automatically wires `PreSkillShellCommand` on Claude Code `2.1.332` and newer while keeping older versions clean.
- **Path-scoped project lessons (fewer wasted tokens):** lessons in `.claude/auto-build-lessons.md` now support optional path globs (such as `- [hooks/**, lib/policy.mjs] ...` or `[applies-to: ...]`) so `preflight` injects only the lessons relevant to your changed or planned files (`lessons: <matched>/<total>`), while plain lessons stay global.
- **Sharper verification rules (`auto-build-rules.md`):** adds a two-sided test check (catching both hollow/weak and unnecessary tests), a compact L2/L3 edge-case hunt checklist, and entry-point reachability + verdict triage (`CONFIRMED`, `PLAUSIBLE`, `UNREACHABLE`, `INTENDED`) to prevent false-positive fix loops—with zero bytes added to `SKILL.md`.

### Added

- **Expanded `PreToolUse` / `PreSkillShellCommand` guards:**
  - Blocks net-new comment suppressions across JS/TS/JSX/TSX/Vue/Svelte/CSS/SCSS edits while preserving existing suppressions and ignoring suppressions mentioned inside strings or regular expressions.
  - Blocks `git clean -f`/`--force` (allowing dry runs), `git checkout -- .` / `git checkout .`, and `git restore .` (allowing stage-only `git restore --staged` / `-S`).
  - Blocks writes to `.git/` (except `.git/info/exclude`) and `~/.gitconfig`, dangerous `git -c` / `--config-env` / `git config` / `GIT_CONFIG_*` execution keys (`core.hooksPath` outside the repo, non-disabled `core.fsmonitor` and `diff.external`, `core.sshCommand`, `filter.*.clean/smudge/process`, and `!` shell aliases), and piped or grouped remote shell execution across POSIX and PowerShell.
  - Blocks shell writes and `git add` targeting real `.env` files while allowing safe committed templates (`.env.example`, `.env.sample`, `.env.template`, `.env.defaults`, `.env.dist`).
- **Guard heartbeat, rotated block log & version-gated `PreSkillShellCommand`:**
  - `PreToolUse` / `PreSkillShellCommand` records a local last-seen heartbeat and appends sanitized, secret-redacted block entries to a rotated local block log without ever altering hook exit codes on log failure.
  - `t3-auto-build doctor` checks whether wired hooks have been observed firing and verifies `PreSkillShellCommand` wiring against your installed Claude Code version (`>= 2.1.332`).
  - `t3-auto-build status` summarizes guard observation status and blocked calls over the last 7 days.
- **Path-scoped lessons:**
  - `preflight` matches scoped lessons against modified/untracked files and plan-referenced paths, falls back to global lessons when no files are modified or planned yet, and reports `lessons: <matched>/<total>`.
  - `finish --lesson` accepts and normalizes optional scope prefixes, and `t3-auto-build lessons` displays `[global]` and `[scope]` tags clearly.

### Changed

- **Compact QA verification guidance:** updated installed `auto-build-rules.md` (`t3-auto-build ref rules`) with the two-sided test check, L2/L3 edge-case hunt checklist, and entry-point reachability / disputed-blocker triage rules while keeping `SKILL.md` size unchanged.
- **Claude retry-watchdog note:** verified against Claude Code `2.1.346` that bare `CLAUDE_CODE_RETRY_WATCHDOG` is not recognized while `CLAUDE_CODE_RETRY_WATCHDOG_MAX_SUBAGENT_MODEL_LIMIT_WAIT_MS` exists as an internal setting, so `init` leaves `settings.json` untouched and documents the opt-in setting in the README.

### Security

- **Redacted, symlink-safe guard observability:** the guard heartbeat and rotated block log refuse symlinks and non-regular files, never log file contents, delegate prompts, or arbitrary `.env` shell write payloads, and scrub credential URLs (`scheme://user:pass@host`) and secret tokens before writing.
- **Symlink-safe plan inspection:** `preflight` verifies `.claude` and `.claude/auto-build-plan.md` stay inside the project without following symlinks when extracting plan paths for scoped lesson filtering.

### Updating from 3.3.x

- Run `npx t3-auto-build@3.4.0 init --yes` (or `npm install -g t3-auto-build@3.4.0 && t3-auto-build init --yes`) to refresh hooks, `auto-build-rules.md`, and version-gated `PreSkillShellCommand` wiring while preserving your saved config, tiers, and ladders, then restart T3 Code (and any open Claude Code sessions).

## [3.3.0] - 2026-12-13

Version **3.3.0** adds **GPT-6.3 Astra** to the standard Codex roster, introduces **per-repository safety policies** (`.claude/auto-build-policy.json`), adds a single read-only **`t3-auto-build status`** dashboard command, brings **Windows PowerShell deletion protection** up to parity with POSIX `rm`, and stops `init` from changing your Claude Code default model unless you pass `--parent`.

### Highlights

- **GPT-6.3 Astra joins the standard Codex pool:** paid Codex tiers (`plus`, `pro-*`, `business`, `api`) now include `gpt-6.3-astra` in the standard pool (taking advantage of OpenAI's 3× included allowance) for planning, building, testing, and auditing—while `gpt-6.1-sol` stays Codex's primary auditor and `gpt-6.2-astra` / `gpt-6-astra` remain scarce overflow backups.
- **Per-repository guardrails (`.claude/auto-build-policy.json`):** commit a small, declarative policy file in any repo to enforce a minimum task level, cap parallel builders, require full `L3` rigor on sensitive folders (like `auth/**` or `hooks/**`), or require dual-model audits. Policies can only **tighten** your settings, never weaken them.
- **One-command health snapshot (`t3-auto-build status`):** check your installed vs. CLI version, subscription tiers, cached quota windows and reset countdowns, active cooldowns, availability/drift counts, active and saved runs, lessons, repo policy, and 30-day stats (with advisory model health warnings) in one fast, read-only command. Pass `--refresh` to fetch live quota or `--json` for scripts.
- **Windows PowerShell deletion guard parity:** `PreToolUse` now blocks risky PowerShell recursive deletions (`Remove-Item`, `ri`, `rd`, `rmdir`, `del`, `erase` with `-Recurse`/`-r`) on broad or protected paths (`~`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, `.`, `..`, `.git`, `*`, drive roots, and command substitutions) while allowing normal local cleanup like `Remove-Item -Recurse dist` or `-Recurse:$false`.
- **Opt-in `--parent` model setup:** `init` no longer prompts for a parent model or edits `model` / `effortLevel` in Claude Code's `settings.json` unless you explicitly pass `--parent`. Existing users' `settings.json` values are preserved on `init` and `upgrade`.

### Added

- **GPT-6.3 Astra in Codex ladders:**
  - Added `gpt-6.3-astra` as a top-tier standard Planner and Builder (A & B), strong Tester, and high-effort Auditor on paid Codex tiers (`plus`, `pro-100`, `pro-200`, `pro-500`, `business`, `api`).
  - Ordered Codex tier rosters newest-first so ties consistently prefer newer releases.
- **Per-repository policy (`.claude/auto-build-policy.json`):**
  - Supports four tightening-only keys: `minLevel` (`L1`, `L2`, or `L3`, flooring complexity even with `--fast`), `maxParallelBuilders` (`1..6`, never exceeding your global cap), `strictPaths` (relative path globs that force `L3` when matching changed files), and `requireDualAudit` (blocks `--no-audit`, including when resuming a saved run).
  - Enforced by `preflight` and validated by `doctor`; unknown keys or invalid values fail closed.
  - `preflight` automatically adds `!/.claude/auto-build-policy.json` alongside `/.claude/auto-build-*` in `.git/info/exclude` (and backfills upgraded repos) so policy files stay trackable in Git.
- **Unified `t3-auto-build status [--cwd <dir>] [--refresh] [--json]`:**
  - Read-only by default (uses cached quota and never mutates lock files); add `--refresh` to run live quota readers.
  - Highlights advisory model health warnings when a model has a 50%+ failover or rejection rate across 5+ dispatches in the last 30 days (informational only; never reorders ladders).

### Changed

- **Opt-in `--parent` during setup and upgrades:**
  - Removed the interactive `"Parent model"` prompt from `init`.
  - `init` writes `model` and `effortLevel` to Claude Code's `settings.json` only when `--parent <sonnet|opus|fable>` is explicitly passed; plain `init` and `upgrade` leave existing `settings.json` model settings untouched while keeping `uninstall` cleanup records intact.

### Security

- **Windows PowerShell destructive-command guard:** `PreToolUse` now parses PowerShell recursive removal commands cleanly across inline `<# ... #>` block comments, `pwsh -Command` / `powershell -Command` payloads, nested parenthesized expressions (such as `(Get-Location).Path`), comma-separated `@(...)` array targets, drive-relative protected paths (`C:.`, `C:..`, `C:*`, `C:.git`), and whitespace/empty-quoted parameter forms.
- **Safe untrusted-repo policy boundary:** `.claude/auto-build-policy.json` is strictly declarative and tightening-only, never executes commands, refuses symlinks/junctions escaping the repo or files over 64 KiB, and checks `requireDualAudit` before `--resume <id>` swaps saved run files.

### Updating from 3.2.x

- **To add `gpt-6.3-astra` and the updated Codex ladders to your saved config:** run `npx t3-auto-build@3.3.0 init --reset-ladders --yes` (or `npm install -g t3-auto-build@3.3.0 && t3-auto-build init --reset-ladders --yes`), then restart T3 Code. Your old config is backed up automatically to `.bak`.
- **To keep your current ladders and only refresh hooks, `SKILL.md`, and rules:** run `npx t3-auto-build@3.3.0 init --yes` and restart T3 Code.

## [3.2.1] - 2026-12-08

Version **3.2.1** makes `CLAUDE.md` updates safer: Auto Build marks the section it owns, updates only that section, and preserves your surrounding instructions.

### Fixed

- **Preserve personal `CLAUDE.md` instructions:** new installs wrap Auto Build's guidance in managed-section markers. Updates replace only that section, and `uninstall` removes it only when it is unchanged. Text before and after the section is preserved byte-for-byte.
- **Safely migrate earlier installs:** `init` migrates an unmarked file only when the manifest proves ownership or the installed template is an exact prefix. If ownership is unclear, the file is left untouched, including with `--force`.
- **Accurate diagnostics:** `doctor` checks the managed section's hash, so personal text outside it does not produce a modified-file warning.

### Updating from 3.2.0

Run `npx t3-auto-build@3.2.1 init --yes` (or `npm install -g t3-auto-build@3.2.1 && t3-auto-build init --yes`), then restart T3 Code. Review your `CLAUDE.md` to confirm your personal instructions remain outside the Auto Build markers.

## [3.2.0] - 2026-12-08

Version **3.2.0** introduces a **read-only whole-project audit (`$auto-build --audit`)**, renames diff-fixing mode to **`--review`**, makes custom models in **`catalog.overrides.json`** work end-to-end, and turns plan checks, diff checks, saved runs, lessons, and Step 7 bookkeeping into fast CLI commands.

### Highlights

- **Audit a whole project without touching your code (`$auto-build --audit`):** automatically picks only the lenses that fit your repo (e.g., no UI checks on a library), runs your tests/linter first, verifies every `Bug`/`Risk` finding with a second model, and writes a concise `.claude/auto-build-audit.md` report that tracks `New`, `Open`, and `Fixed` issues across runs. Pass `--live=http://localhost:3000` to also check a running web app, or follow up with `$auto-build fix audit findings 1,3`.
- **Clearer naming (`--review` vs `--audit`):** diff review-and-fix mode is now `$auto-build --review` (editing your uncommitted diff to fix issues), freeing `--audit` for the read-only whole-project audit. `--audit-only` still works as a deprecated alias.
- **Add or tune models without waiting for a release (`catalog.overrides.json`):** custom `models` entries (including optional per-role capability `bands` and `effort`) now apply everywhere—hooks, ladders, `preflight`, `sync-models`, `SKILL.md`, and `doctor --fix`.
- **More reliable orchestration & local inspection:** new deterministic CLI commands (`check-plan`, `check-diff`, `finish`, `runs`, `lessons`) replace fragile manual bookkeeping and make it easy to inspect or clean up saved runs and lessons.

### Added

- **Read-only project audit (`$auto-build --audit`):**
  - Run `$auto-build --audit`, scope to a folder (`$auto-build --audit packages/web`), pick specific lenses (`$auto-build --audit=security,api`), or inspect an already-running app (`--live=http://localhost:3000`).
  - Never edits project files (verified automatically by `check-diff`) and never stashes an active unfinished build.
  - **`t3-auto-build audit-scope`:** detects up to 12 project-aware lenses (`correctness`, `security`, `tests`, `maintainability`, plus detected `ui`, `cli`, `api`, `performance`, `deps` offline-only, `data`, `docs`, `ops`), splits work into up to 6 auditor groups (3 under `--budget`), and ranks files by hotspot score.
  - **`t3-auto-build audit-report`:** validates and atomically promotes `.claude/auto-build-audit.next.json` into `.claude/auto-build-audit.json` / `.prev.json`, matches findings across moved lines via SHA-256 fingerprints, and renders a 100-line-max `.claude/auto-build-audit.md` delta report.
  - **`t3-auto-build ref audit`:** full reference for the `--audit` pipeline, lenses, verification rules, and follow-up fixes.
- **Full `catalog.overrides.json` `models` support:**
  - Add new models or override `bands` and `effort` for existing models in `<config dir>/catalog.overrides.json`; omitted `pool`, `scarceQuota`, `family`, and `version` fields inherit safely from built-in/existing models.
  - Applied consistently across hooks, ladders, `preflight`, `init`, `check-models`, `sync-models`, and `SKILL.md` rendering.
  - `doctor` warns when `catalog.overrides.json` drifts from `auto-build-runtime.json` or `SKILL.md`, and `doctor --fix --yes` re-syncs them.
- **Deterministic lifecycle commands:**
  - **`t3-auto-build finish`:** single Step 7 command to record step + `run` telemetry traces, append up to 2 lessons (kept to the newest 20 and git-excluded), and clean up state/plan files on `--status DONE`.
  - **`t3-auto-build check-plan`:** validates `.claude/auto-build-plan.md` line caps, required headings, and parallel wave file disjointness.
  - **`t3-auto-build check-diff`:** checks `git status` (expanding untracked directories, non-ASCII paths, renames, and type changes) against preflight's baseline and `--owned` paths.
  - **`t3-auto-build runs` & `t3-auto-build lessons`:** inspect, show, or clean `.claude/auto-build-saved/` runs and `.claude/auto-build-lessons.md` (omitting the subcommand defaults to `list`).
- **Rust and shell auto-formatting:** `PostToolUse` now also formats `.rs` files with `rustfmt` and `.sh` files with `shfmt -w` when installed on your global `PATH`.

### Changed

- **Renamed `--audit-only` to `--review`:** use `$auto-build --review` to test, audit, and fix your uncommitted diff.
- **Stricter `preflight` flag checks:** `preflight` now returns normalized `flags` and `errors`, exiting with code `2` on invalid or conflicting flag combinations (such as `--audit --commit` or a non-`http(s)://` `--live` URL) without stashing active run files.

### Deprecated

- **`--audit-only` and `finish --status AUDIT_ONLY`:** still accepted and automatically mapped to `--review` / `REVIEW` with a deprecation warning through 3.x (planned for removal in 4.0.0).

### Security

- **Untrusted repository & URL boundaries:** `audit-scope` reads manifests as text only without running repo scripts or following symlinks outside the scope; `--live=<url>` accepts only `http://` or `https://` URLs; `catalog.overrides.json`, `finish`, `runs`, `lessons`, and `audit-report` refuse symlink escapes and use locked/atomic writes; `PostToolUse` formatters only run from global `PATH` (never `node_modules/.bin`).

### Updating from 3.1.x

Run `npx t3-auto-build@3.2.0 init --yes` (or `npm install -g t3-auto-build@3.2.0 && t3-auto-build init --yes`), then restart T3 Code so updated hooks and `SKILL.md` load. Your existing config, tiers, and ladders are preserved.

## [3.1.1] - 2026-12-07

### Added

- **One-step canary clear (`--keep-pools`):** `t3-auto-build quota clear <provider> --keep-pools` clears only `provider:<p>` while preserving `tier:<p>:*` pool locks (`--all` and model subjects reject `--keep-pools` with exit code `2`).

### Changed

- **Canary recheck flow (`lib/ref.mjs`):** `recheck-via-t3 canary` instructions now use `quota clear provider:<provider> --keep-pools` instead of clearing and manually restoring each pool lock.
- **Quota RPC client version (`lib/quota/usage.mjs`):** Codex `account/rateLimits/read` `clientInfo.version` now uses `PACKAGE_VERSION` instead of a hardcoded `'3.0.0'`.

### Fixed

- **Telemetry toggle, locked rotation & rotated `stats` (`lib/telemetry.mjs`):** `recordTrace` checks `telemetry.enabled !== false` directly (still validating entries first), serializes size checks, `.1` rotation, and appends under `withFileLock` with locked symlink and `stillHeld()` re-checks, and `summarizeStats` includes regular rotated `.1` ledger entries within `--days`.

### Security

- **Deferred `tool_call` & ACP `Bash` guards (`hooks/pre-tool-use.mjs`, `lib/settings.mjs`):** `PreToolUse` now matches `tool_call` / `mcp__.*__tool_call`, recursively unwrapping `tool_call` payloads targeting `delegate_task` and validating `arguments` as an object. The `Bash` guard also inspects `acp-mcp-call` and `T3_ACP_MCP_CALL` invocations targeting `delegate_task` or `tool_call` across POSIX and PowerShell quoting, continuations, redirects, and here-strings, requiring literal JSON object payloads without `$` substitution.

## [3.1.0] - 2026-12-02

### Changed

- **Capability-ranked ladders (`lib/plans.mjs`):** every model has a capability band per role (3 frontier, 2 strong, 1 fallback, 0 last resort), from current benchmarks and vendor guidance. Ladders sort by band across providers, and providers alternate only between equal bands; this replaces the per-provider round-robin. Builder A (UI, multi-file) starts with Claude Opus 5.5; Builder B (algorithms, debugging) starts with the band-3 algorithm models. Triage models (Haiku, Luna) trail every capable builder, and Gemini 4 Carbon plans and audits but never builds or tests.
- **Auditors:** GPT-6.1 Sol audits ahead of GPT-6.2 (the 6.2 models report blockers less reliably), and Dual Audit pairs the two strongest providers' top auditors.
- **Effort:** planners run at high, Fable at high everywhere, and Gemini 4 Neon and Hydrogen build and test at high. Other roles follow the skill's per-level effort.
- **Tier rosters:** Codex `free`/`go` get only `gpt-6-luna` (GPT-5.6 models are gone from Codex). Antigravity `free` and Google AI `plus` get only Gemini 4 Hydrogen. Claude `team-premium` adds Fable 5.2 (weekly cap) and the `fable` parent option.
- **Quota pace (`preflight`):** a pool short of quota (pace score under 50) drops one capability band instead of overriding the order, so it never falls behind last-resort models; healthy pools keep the capability order.
- **Triage binds:** the parent no longer overrides Triage's level or shape. Only `--fast`, `--strict` and `--budget` change them, and a disagreement goes under `Assumptions:`.
- **Node 22 or newer:** `engines` is now `>=22.0.0`, and CI runs Node 22, 24 and 26, the supported LTS lines. Node 18 (end of life 2025-04-30) and 20 (2026-04-30) are no longer supported or tested.
- **Delegation:** the skill delegates Triage, Architect, Builder, Tester and the cross-provider audit in every run, including `--plan-only` and `--dry-run`, and says so when it cannot.
- **Skill:** Step 0 reads `preflight`'s full text output; unsettled `UNVERIFIED:` items go under `Not checked:`; the skill size cap is now 8 KiB.
- **State file:** `remaining` names each pending wave or step and its files, and a run that ends `DONE` deletes the file.

### Added

- **Lessons file:** runs may append up to 2 evidence-backed lines to `.claude/auto-build-lessons.md`; `preflight` prints the last 20 as data for Triage, Architect and Builders (never Auditors or the blind Tester).
- **Plan file:** in L2/L3 runs and `--plan-only`, the Architect writes the plan to `.claude/auto-build-plan.md` (at most 40 lines for L2, 60 for L3; was 25 in chat) and returns only the path and waves, so the parent context stays small (an Architect that cannot write files returns `Plan: inline` and the plan, and the skill writes it). The report links it; `--resume` drops a saved `--plan-only` so the plan gets built. The L3 Cross-Check and edited-plan check are read-only plan checkers that return `BLOCKER:`/`NIT:` bullets or `none`. The blind Tester never reads the plan or lessons files. Edit it and `--resume` builds the edited plan, after an Architect checks the edit; `preflight` prints `plan: … (N waves, edited since saved)`. The Architect now has a fixed output format (Waves, Contracts, Edge cases, Tests).
- **Saved runs:** a new run no longer overwrites an unfinished one. Step 0 `preflight` moves the previous run's state and plan files to `.claude/auto-build-saved/<id>/` (self-gitignored, newest 5 kept), and `--resume <id>` swaps a saved run back in. A bare `t3-auto-build preflight` and `--dry-run` never move files.
- **Run files stay out of git:** Step 0 `preflight` adds `/.claude/auto-build-*` to the project's `info/exclude` itself, so the plan, lessons and saved runs are never left untracked-but-visible. `--resume` works from a plan file alone (a `--plan-only` run that did not save state), and such a plan counts as edited so it gets checked.
- **Resume routing check:** the state file records dispatched `models`; `preflight` prints `resume: routing changed` when one has left the live ladders, and the run continues on the live ladders.
- **`init --reset-ladders`:** rebuilds `models`, `allowlist` and `ladders` from the current catalog for your saved tiers, after a backup. A rebuild (this or a tier change) now also keeps `telemetry`, `preflight`, `catalogOverrides` and your `retiredModels` entries, and recomputes plan restrictions.

### Security

- **Git guard:** `git push --mirror` is blocked like `--force`.
- **Saved runs:** `preflight` never moves or deletes files through a `.claude` or `.claude/auto-build-saved` link that leads out of the project, and replaces a link at a file it writes instead of writing through it.

### Updating from 3.0.x

Re-run `init --reset-ladders --yes` to move a saved config to the new ladders. Plain `init --yes` refreshes the skill and rules file and keeps your ladders.

## [3.0.2] - 2026-12-01

### Changed

- **Builder status (`auto-build-rules.md`):** Builders and Fixers now report `Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT` on line 2. A blocked build is not audited: the orchestrator supplies missing context once, then moves down the ladder or stops. Concerns reach the auditor as Builder claims.
- **Builder self-review:** Builders read the diff of their own files and fix what they find before reporting.
- **Scoped re-audit:** After a fix round, auditors mark their earlier blockers fixed or not fixed and check the fix's changes instead of the whole diff. Tests and lint still run in full.
- **Smaller skill:** the Step 7 report line now points to the rules file layout, leaving room under the 6 KiB size budget.
- **Updating from 3.0.1:** re-run `init` to refresh the skill and rules file. If you edited `auto-build-rules.md`, `init` keeps your copy: merge in `t3-auto-build ref rules`, or use `init --force` (it backs your edited files up first).

## [3.0.1] - 2026-12-01

### Changed

- **Delegate and parent output formatting (`lib/ref.mjs`, `auto-build-rules.md`):** Added an `Output format` section to `auto-build-rules.md` (`t3-auto-build ref rules`) with compact, consistent reply skeletons for Triage, Builder, Fixer (`Before` / `Fix` / `After`), Tester, and Auditor (`VERDICT:` on line 2), plus a 1-line mid-run wave progress rule and a top-loaded Step 7 parent report layout with a Markdown `Model Trace` table. The skill's Step 7 now points to this layout.
- **Delegate input (`auto-build-rules.md`):** Handoff Packets follow one fixed field order. Contracts state only what the task asks, with orchestrator additions marked `Decided:`. Builders build only the task and contract. Auditors get evidence, not the orchestrator's opinions. Delegates name their model id, and the Model Trace always records the dispatched id, logging a real model swap as a substitution. The isolation rules name `agy` as the Antigravity CLI.
- **README workflow diagram:** redrawn in plain words, with the blind tester, the L0 self-check and the stop-and-resume path after 2 failed fix rounds.
- **Updating from 3.0.0:** `upgrade` on a schema 3 config now says to re-run `init`, and the README explains it. Re-running `init` refreshes the skill, rules file and core files and keeps your plans.
- **Core communication rules (`core/CLAUDE.md`):** Tightened `Communication Style` to skip tool-call narration and code restatements, and to use compact Markdown tables for multi-item comparisons or summaries.

## [3.0.0] - 2026-12-01

Version 3.0.0 cuts the `$auto-build` skill context by over 70%, replaces multi-step startup checks with a single `preflight` command, and adds live quota-aware routing so work automatically avoids low-quota pools. It also introduces schema v3 configs with `catalog.overrides.json`, a local run ledger with `stats`, self-healing `doctor --fix`, and stricter safety guards.

### Highlights

- **70%+ smaller skill context:** Rendered `SKILL.md` shrinks to 5.0–6.0 KiB (~5.2 KB template, down from ~21 KB), loading flag, cooldown, state, and rule references on demand via `t3-auto-build ref`.
- **One-call Step 0 (`preflight`):** `t3-auto-build preflight --json` runs model checks, prunes and rechecks cooldowns, reads live quotas, and returns active locks, resolved ladders, `git status` baseline, and resume state.
- **Live quota-aware routing:** Reads remaining quota from Claude, Codex and Antigravity, sorts eligible ladder entries by remaining pace, auto-locks nearly exhausted pools (and unlocks them when the quota resets early), and handles mid-run quota errors with `quota check --on-error`.
- **Self-healing installs (`doctor --fix`):** Dry-run by default; repairs missing or drifted hooks, the rules file, manifest hashes, skill mirrors, the runtime snapshot, and the state file's git `info/exclude` entry.
- **Local run ledger and stats:** Record steps with `trace record` and review runs, failovers, and audit rejections with `stats` — kept strictly on your machine.
- **Stricter verification:** Auditors check the diff against the task, fixers reproduce a failure before fixing it, and unsettled findings are checked or reported instead of silently passed.
- **Stricter guards and model overrides:** Hardens secret-file, `rm`, `git`, `delegate_task`, symlink, and payload-size guards, and lets v3 configs retire or alias models via `catalog.overrides.json`.

### Breaking changes and upgrade steps

- **Schema v3 configs:** New subscription installs and `upgrade` write `schemaVersion: 3`. 2.x hooks and CLI do not recognize schema 3 and fall back to default settings — restore the `.bak` config backup before downgrading.
- **2.x is no longer supported:** 2.x and older get no further fixes, including security fixes. See [SECURITY.md](SECURITY.md#supported-versions).
- **Upgrade behavior:** `upgrade` now converts both v1 and v2 configs to v3, backing up files it may change and restoring them if a write fails. It stops before writing if an installed hook has local changes.
- **Upgrading from 2.x:**
  1. Run `npx t3-auto-build@3.0.0 upgrade`. If it stops because an installed hook was edited locally, run `npx t3-auto-build@3.0.0 init --force` (which backs up edits to `.bak`) and re-run `upgrade`.
  2. Restart T3 Code (and any open Claude Code sessions) so updated hooks and `settings.json` load.
  3. Upgrading from 1.x? Run `upgrade` as above, then set your real tiers with `npx t3-auto-build@3.0.0 init --claude-tier <tier> --codex-tier <tier> --antigravity-tier <tier>` and restart T3 Code. See [Upgrading](README.md#upgrading) and [Migrating from v1](README.md#migrating-from-v1).

### Added

- **Preflight and quota routing:**
  - `preflight [--json] [--flags <text>] [--cwd <dir>] [--refresh]`: single deterministic Step 0 call that runs model checks (cooldown pruning and lock rechecks) and reports active locks, resolved ladders, `recheck-via-t3` canaries, `git status` baseline, resume state, `quota`, `expiresAt`, and `configHash`.
  - Quota-paced routing in `preflight`: reads provider quota (capped at 20s; timed-out reads are aborted so no late cache or lock writes happen, falling back to cache marked stale), caches it in `auto-build-quota.json` (no account IDs or emails), and orders eligible ladder entries by pace (scarce pools stay last; unknown pace keeps ladder order).
  - Preflight `warnings`: suggests `--budget` when the parent model's weekly quota is known and under 20% (never changes the parent; `quota.claudeUsage: false` turns Claude quota off).
  - Quota readers: Codex (`codex app-server`, experimental), Antigravity (`agy -p /usage`), and Claude (`claude -p /usage --no-session-persistence --safe-mode`; on by default, saves no session).
  - `quota check [subject] [--refresh] [--on-error] [--claude-usage] [--json]`: reads live quota and writes or lifts threshold locks; `--on-error` waits out a reset under 2 minutes away and answers `retry`, else answers `failover` and burst-locks that pool when no window is exhausted.
- **CLI and diagnostics:**
  - `ref <flags|cooldowns|state|rules|all>`: on-demand reference text rendered from the installed config.
  - `trace record` and `stats [--days <n>] [--json]`: local JSONL run ledger (`auto-build-ledger.jsonl`) with size rotation and a summary report.
  - `doctor --fix [--yes] [--cwd <dir>]`: dry-run by default; repairs missing or drifted hooks, `auto-build-rules.md` and their manifest hashes, skill mirrors, `auto-build-runtime.json`, and the state file's git `info/exclude` entry.
- **Configuration and workflow rules:**
  - `catalog.overrides.json` (v3 configs): retire additional models and alias model names without a package release (`models` entries are validated but not yet applied).
  - Config keys `telemetry`, `preflight`, `catalogOverrides`, and `quota` (`minRemainingPct`, `ttlMs`, `claudeUsage`, `burstLockMs`).
  - Generated `auto-build-runtime.json` snapshot of the allowlist and bans for v3 configs.
  - Skill rules: every handoff packet (builder, tester, auditor, architect) carries the repo profile's test isolation rules; shared contracts land in wave 1 and stay frozen for parallel builders; after fix round 2 only a logged, re-verified orchestrator micro-patch (10 lines or fewer) is allowed; auditors receive blind tests and results, and any auditor's reproduced `BLOCKER` vetoes approval.
  - Role rules (installed as `auto-build-rules.md` by `init` and `upgrade`, refreshed by `sync-models`, also printed by `ref rules`, and carried in handoff packets and the Triage prompt): auditors report missing, unrequested or wrongly built behavior against the task, treat builder claims as unverified, and mark what they cannot settle `UNVERIFIED` for the orchestrator to check; fixers show a failing command before editing and passing after, or say why none can; testers take expected values from the task or spec; delegates start no subagents.
  - Triage: `REPO_BRIEF` names the top callers of changed interfaces and marks the rest `unverified`; changes to untrusted-input parsing, filesystem path resolution, outbound network calls or secret handling are `L3`.
- **Builders, catalog and project:**
  - Builder rules (`auto-build-rules.md`): reuse existing code and the standard library, no speculative abstractions, list assumptions, and optional Context7 verification of third-party library APIs.
  - Skill template (`skills/auto-build/SKILL.md.tmpl`): terse sub-agent replies and a `Not checked:` line in the final report.
  - Core rules (`core/CLAUDE.md`): state assumptions and tradeoffs, reuse before adding code, simplest design.
  - Installed version: `init` and `upgrade` record the package version in the manifest, and `doctor` prints it (warning when it differs from the running CLI).
  - Catalog & tiers (`lib/plans.mjs`): added `gpt-6.2-sol` (standard) and `gpt-6.2-astra` (scarce `astra` pool) to paid Codex tiers (`plus`, `pro-100`, `pro-200`, `pro-500`, `business`, `api`), and added `claude-fable-5-2` (scarce `fable` pool + `--parent fable`) to Claude `max`.
  - Documentation (`README.md`): Context7 note under Optional tools; how to update an existing install; how to adopt newly released models; grouped Table of Contents.
  - GitHub workflows & templates (`.github/`): hardened `publish.yml` OIDC `id-token: write` scope, release-tag verification, and `package-manager-cache: false`; added tailored issue templates for model/tier updates, hook guard false positives, and documentation improvements.

### Changed

- **Skill and hooks:**
  - Slimmed `SKILL.md` template to ~5.2 KB (down from ~21 KB) and rendered `SKILL.md` to 5.0–6.0 KiB using `preflight --json`, on-demand `t3-auto-build ref`, and compact numbered allowlist indices.
  - Moved the model catalog and retired list to `hooks/_catalog.mjs`, installed with the hooks.
  - `pre-tool-use.mjs` returns early for unguarded tools (`Read`, `Grep`, `Glob`, etc.) after checking input shape; `pre-compact.mjs` omits empty list lines.
- **Quota and cooldowns:**
  - Quota windows at or below `quota.minRemainingPct` (default `3`) lock the mapped provider or pool until reset without shortening a longer lock. A later live read lifts that lock early when every window read for it is above the threshold; manual, probe and burst locks are not lifted.
  - After a mid-run quota error, the skill runs `quota check <provider:model> --on-error` and follows its action (`quota set` remains the manual fallback).
  - Cooldown, availability, and quota lock writes take a file lock and replace files atomically.
  - Dated model bans (e.g. `claude-x-20250101`) block both that ID and its undated name, which also matches other dated releases of that model.
- **Install, config, and maintenance:**
  - Config validation is stricter while still allowing legacy malformed `retiredModels` lists to upgrade.
  - Settings backups use `settings.json.bak`, `.bak.1`, etc., reusing an identical existing backup.
  - Manifest ownership: `init --force` records identical files so `uninstall` removes them; plain `init`, `sync-models`, and `doctor --fix` never claim an unowned identical skill mirror.
  - `uninstall` now also removes `auto-build-quota.json` and `auto-build-runtime.json`.
  - Developer internals and CI: split modules into `lib/install/{plan,write,upgrade}.mjs` and `lib/discover/{sources,merge,cache}.mjs`; CI syntax checks cover `lib/*/*.mjs`; publish workflow fails unless `HEAD` is the `v<version>` tag commit.

### Fixed

- Legacy `tier:<provider>:heavy` cooldowns now also lock the catalog's scarce models for that provider, unless the config lists its own `heavyModels`.
- `sync-models --force` now forwards `--force` to config sync so an edited managed `SKILL.md` is backed up and replaced.
- The `git push` guard no longer blocks a branch name such as `bug-fix`; force flags stay blocked.
- The Antigravity CLI is now found as `agy` (then `antigravity`), so `doctor` no longer reports it missing, model checks record its version, and `init` can suggest `tri-provider`.

### Security

- **PreToolUse guards:**
  - Strips NTFS alternate data stream suffixes (`:stream`, `::$DATA`) from `Edit`/`Write`/`MultiEdit` paths before the secret-file check.
  - Blocks brace-list and bare whole-variable `rm` targets.
  - Detects force pushes, `+ref` pushes, and `git reset --hard` even after git global options (`-C`, `-c`, `--git-dir`, etc.).
  - Blocks non-object `delegate_task` `target` values and validates the `model` option.
- **Hook input limits:** Caps hook stdin at 8 MiB; `pre-tool-use.mjs` blocks oversized payloads while other hooks fail open.
- **Symlink and ledger safety:**
  - Skips symlinked `.bak` backups, refuses a symlinked manifest, and makes `quota clear --all` refuse a symlinked or non-regular cooldown file.
  - Keeps `auto-build-ledger.jsonl` local-only with a fixed set of short single-line fields, refuses symlinked ledger paths, and supports `telemetry.enabled: false`.
- **Catalog override safety:** `catalog.overrides.json` cannot un-retire built-in retired models or alias retired models, cross-provider targets, or two built-in models; invalid files are ignored except for a well-formed `retiredModels` list.

### Docs

- Restructured [README.md](README.md) with a plain-language User Guide at the top and an [Advanced reference](README.md#advanced-reference) section below.
- Aligned `CONTRIBUTING.md`, `SECURITY.md`, and `.github/` workflows and issue templates with 3.0.0 (test isolation, sanitize checks, project structure, and release workflows).
- Added a [Credits](README.md#credits) section for [superpowers](https://github.com/obra/superpowers), [mattpocock/skills](https://github.com/mattpocock/skills) and [ECC](https://github.com/affaan-m/ECC), which inspired some audit, testing, debugging and triage rules.

## [2.2.0] - 2026-11-27

### Added

- Multi-provider `SKILL.md` mirroring (`lib/mirrors.mjs`): `init`, `upgrade`, and `sync-models` now mirror the rendered `auto-build/SKILL.md` into existing provider skill directories (`~/.codex/skills`, `~/.agents/skills`, `~/.gemini/config/skills`, and T3 Code Antigravity `config/skills` profiles, resolving Antigravity junctions inside `$HOME`) by default (`--skill-targets auto`), with `--skill-targets none` and `--skill-targets <dir1>,<dir2>` overrides.
- Manifest, `doctor`, and `uninstall` mirror lifecycle (`lib/manifest.mjs`, `lib/install.mjs`, `lib/doctor.mjs`): tracked `skillMirrors` hashes, symlink safety via `safePath`, user-edit preservation (`.bak` backups on `--force`), `--modules core` and `uninstall` cleanup, and `doctor` verification.

### Changed

- Skill template (`skills/auto-build/SKILL.md.tmpl`): explicitly requires delegating Triage, Builder, and `L1`–`L3` Cross-Provider Audit and emitting the Step 7 Model Trace whenever `delegate_task` is available (directly or via T3's ACP fallback).
- Documentation (`README.md`): updated CLI examples to `2.2.0`, fixed clipped `Step 0` Mermaid labels and `L0` vs `L1`–`L3` audit/blind-test flow, documented `--skill-targets` and Claude-only `settings.json` hook scope, fixed `quota clear` synopsis and misplaced `availability mark` snippet, and removed leftover internal hook notes.

## [2.1.2] - 2026-11-26

### Changed

- Documentation (`README.md`): added a Table of Contents, split multi-command Quick Start and model-drift snippets into dedicated copy-pasteable blocks, compacted the Mermaid workflow diagram labels to avoid clipping, and broke dense `sync-models`, workflow, and cooldown prose into scannable bullets.

## [2.1.1] - 2026-11-26

### Changed

- Documentation (`README.md`): aligned onboarding, `12h` availability cache and safe-by-default model drift (`--apply --dry-run`), `sync-models` v2 candidate/probe behavior, `gpt-6.1-terra`/`gpt-6.1-sol` starting models, custom-instance cooldown isolation, and `Troubleshooting & Common Gotchas` with `2.1.0`.

## [2.1.0] - 2026-11-26

### Fixed

- Quota and cooldown lock matching (`hooks/_quota.mjs`): normalized `tier:` provider alias lookups (`config.tiers`, `HEAVY_MODELS`, `SCARCE_POOL`), gated legacy heavy-model matching on provider match to prevent cross-host leaks, and isolated custom instance keys (`tier:codex-2:*`, `model:codex-2:*`) from canonical providers.
- Rate-limit clock parsing (`hooks/_quota.mjs`): `parseRateLimit()` now honors explicit `UTC`/`GMT`/`Z` clock times via UTC date methods and only enters the `5h` branch when `clockIn()` parses a valid time.
- Quota CLI (`lib/quota.mjs`): `quotaSet()` now uses `host` for `config.tiers` lookup (supporting custom `modelIds`) and falls back to `'heavy'` when `SCARCE_POOL[host]` is absent; `countdown()` returns `'unknown'` for non-finite values and `'0s'` for non-positive durations; `quotaClear()` fixes malformed stub scope for qualified models, matches `tier:` provider aliases via `exactProvider`, and handles display-name/cased qualified model keys.
- Probe cooldowns (`lib/probe.mjs`): `syncModels()` now forwards `{ now }` to `writeCooldowns()`, preserves the longest `until` per cooldown key across probe results in the same run, and exits with code `2` on unknown providers.
- Availability & restrictions (`hooks/_shared.mjs`, `lib/discover.mjs`, `bin/cli.mjs`): aligned staleness boundary to strict `<` with `ttlMs > 0` fallback, preserved live manual marks without a parseable `until` in `put()`, shared normalized `isPlanRestricted()`, and added optional `config` forwarding to `restrictedBy()` for `modelIds` aliases.
- Doctor & install hardening (`lib/doctor.mjs`, `lib/install.mjs`): `doctor` skips `tierId === 'none'` warnings, guards `NaN` availability age, validates `isFile()` / `fileHash()` safely inside `attempt()`, checks `isObject()` for cooldown JSON, and guards `CONFIG_FILE`, `AVAILABILITY_FILE`, and `COOLDOWN_FILE` with `safePath()`; `completeConfig()` no longer masks `ladders: null` before validation.
- CLI & hook guards (`bin/cli.mjs`, `hooks/pre-compact.mjs`, `hooks/pre-tool-use.mjs`): `sync-models --apply --dry-run` no longer writes config or `SKILL.md`; `pre-compact.mjs` renders availability marks whose model names contain spaces or instance hyphens while rejecting control characters; `pre-tool-use.mjs` enforces per-provider allowlist membership (blocking bare `claude-*` calls when native Claude has no allowlisted models).
- Test suite: fixed false-positive cooldown test in `test/v2-edge.test.mjs` and expanded regression coverage to 224 passing tests.

## [2.0.2] - 2026-11-26

### Changed

- Document starting-model orchestrator behavior, task-based starting-model recommendations,
  hook guard scope, and same-thread follow-up rules in README and the skill template.
## [2.0.1] - 2026-11-26

### Added

- `check-models` prints one `provider:model status` line per configured model.
- Lock rechecks: locks longer than 6 hours carry `setAt` and `recheckAfter`. Due provider locks are
  probed (Claude, Codex) or reported as `recheck-via-t3` for a canary delegation. New
  `check-models --recheck-locks`.

### Changed

- Codex `free` and `go` are CLI tiers with `gpt-6-luna`, `gpt-5.6-terra` and `gpt-5.6-luna`, one
  parallel builder and no warning.

### Fixed

- `quota clear` accepts `provider:<provider>`.

## [2.0.0] - 2026-11-26

### Added

- Subscription profiles: `init --claude-tier`, `--codex-tier`, `--antigravity-tier`, `--parent`,
  `--allow-usage-credits`, `--allow-fast-modes` and `--verified-org`.
- Parent-model routing: `init` writes `model` and `effortLevel` to `settings.json` when they are
  absent or still hold the value it wrote.
- Cross-hosted overflow: `claude-sonnet-5-5` and `claude-opus-5-5` on Antigravity `pro`, `ultra-5x`
  and `ultra-20x`, in the scarce `third-party-claude` pool.
- `upgrade`, `check-models`, `availability mark`, `availability status`, `quota set --pool`, and the
  `sync-models` flags `--apply`, `--auto`, `--refresh` and `--probe-scarce`.
- Availability cache `auto-build-availability.json` with a 12-hour probe TTL, manual marks and model
  drift detection through `discovery` adapters.
- Speed-mode guard, controlled by `allowFastModes`.
- `doctor` checks for the v2 schema, availability cache, tier binaries and drift.

### Changed

- **BREAKING:** subscription installs write config `schemaVersion: 2`. An unknown `schemaVersion`
  makes the hooks fall back to default settings.
- **BREAKING:** the default roster is `gpt-6-luna`, `gpt-6.1-terra` and `gpt-6.1-sol` on Codex,
  replacing the `gpt-5.6-*` models.
- **BREAKING:** `pre-tool-use` blocks provider/model conflicts (such as a Claude model on a provider
  that does not host it) and parsed payloads whose `tool_input` is not an object.
- **BREAKING:** pool locks use `tier:<provider>:<pool>` keys, and a lock may name one hosting
  (`model:<provider>:<id>`). Legacy `tier:<provider>:heavy` keys are still read.
- `sync-models` and probes skip scarce-pool models unless `--probe-scarce` is set.
- `session-start` and `pre-compact` report restrictions and availability.
- The `auto-build` skill checks availability on every run and respects the parallel-builder limit.
- `--tiers` records the scarce models as the heavy models.
- `uninstall` also removes the availability cache.
- CI uses `actions/checkout` 7.0.1 and `actions/setup-node` 7.1.0.

### Removed

- Preset bans on `Argon` and `Fable/Mythos`. The built-in retired list blocks `gemini-4-argon`; Fable
  is now a scarce pool on Claude `ultra` and `api`.

### Security

- A built-in retired-model list is always enforced. Configuration can extend it, not shrink it.
- Plan-restricted and unavailable models are blocked at delegation time.

### Migration

1. Run `t3-auto-build upgrade`. It backs up the config to `.bak`, moves your own bans to
   `userBannedModels` and writes a v2 config.
2. Tiers are assumed (Claude `pro`, Codex `plus`, Antigravity `plus`). Set yours with
   `t3-auto-build init --claude-tier <tier> --codex-tier <tier> --antigravity-tier <tier>`.
3. Re-apply custom allowlist entries and `defaultModel`; they are not carried over. Neither is
   `planRestricted`.
4. Restart T3 Code.

See [Migrating from v1](README.md#migrating-from-v1).

## [1.0.1] - 2026-11-26

### Added

- `--version` / `-v`.
- Logo and banner, CI workflow, Dependabot, issue and pull request templates, `SECURITY.md` and
  `CONTRIBUTING.md`.

### Changed

- Rewrote the README and completed the package metadata.

### Fixed

- A pre-compact test now builds its state path portably on POSIX.

## [1.0.0] - 2026-11-26

### Added

- Zero-dependency `t3-auto-build` CLI: `init`, `doctor`, `uninstall`, `sync-models` and `quota`.
- The `auto-build` skill, core `CLAUDE.md`, rules and commands, and presets `tri-provider`,
  `claude-codex` and `claude-only`.
- Guard, session, compaction and formatting hooks.
- Provider detection, cooldown tracking and model probing.

### Security

- Hardened the recursive `rm` guard, cooldown handling, the pre-compact state boundary and
  `sync-models --force`.

[3.4.0]: https://github.com/mirceas94/T3-auto-build/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/mirceas94/T3-auto-build/compare/v3.2.1...v3.3.0
[3.2.1]: https://github.com/mirceas94/T3-auto-build/compare/v3.2.0...v3.2.1
[3.2.0]: https://github.com/mirceas94/T3-auto-build/compare/v3.1.1...v3.2.0
[3.1.1]: https://github.com/mirceas94/T3-auto-build/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/mirceas94/T3-auto-build/compare/v3.0.2...v3.1.0
[3.0.2]: https://github.com/mirceas94/T3-auto-build/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/mirceas94/T3-auto-build/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/mirceas94/T3-auto-build/compare/v2.2.0...v3.0.0
[2.2.0]: https://github.com/mirceas94/T3-auto-build/compare/v2.1.2...v2.2.0
[2.1.2]: https://github.com/mirceas94/T3-auto-build/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/mirceas94/T3-auto-build/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/mirceas94/T3-auto-build/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/mirceas94/T3-auto-build/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/mirceas94/T3-auto-build/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/mirceas94/T3-auto-build/compare/v1.0.1...v2.0.0
[1.0.1]: https://github.com/mirceas94/T3-auto-build/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/mirceas94/T3-auto-build/releases/tag/v1.0.0
