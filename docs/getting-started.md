# Getting Started with T3-auto-build

This guide takes you from zero to your first multi-model `$auto-build` run in T3 Code (or Claude Code), including the two-step plan-then-build flow and report-only project audits.

## Prerequisites

- **[T3 Code](https://t3.codes/download)** (also works with Claude Code).
- **[Node.js 22 or newer](https://nodejs.org/en/download)** (`t3-auto-build` has zero third-party dependencies).
- **At least one eligible subscription plan** across **Claude**, **Codex**, or **Antigravity** (pass `none` for any provider you do not use; see [Routing & Plans](routing-and-plans.md#subscription-tiers) for the full tier matrix).

## 1. Install and initialize

Installing globally puts `t3-auto-build` on your `PATH`, which lets the `$auto-build` skill run `preflight`, `quota`, `finish`, and `ref` commands automatically:

```sh
npm install -g t3-auto-build@3.4.0
t3-auto-build init
```

Prefer not to install globally? Run it with `npx`:

```sh
npx t3-auto-build@3.4.0 init
```

Interactive `init` asks which subscription tier you have for Claude, Codex, and Antigravity, then writes:

- `auto-build.config.json` (your resolved tiers, allowlists, and capability ladders)
- `SKILL.md` (compact `< 8 KiB` orchestrator skill) and `auto-build-rules.md` (on-demand verification rules)
- Reusable slash commands (`/fix`, `/review`, `/handover`) and the Auto Build section in `CLAUDE.md`
- Self-contained Node.js hooks wired into `~/.claude/settings.json` (`PreToolUse`, `PostToolUse`, `SessionStart`, `PreCompact`, and on Claude Code `>= 2.1.332`, `PreSkillShellCommand`)

### Non-interactive install

To skip all prompts (for example in dotfiles or setup scripts), pass your tiers and `--yes`:

```sh
t3-auto-build init --claude-tier max --codex-tier plus --antigravity-tier pro --yes
```

> [!NOTE]
> Running `init --yes` **without** any `--*-tier` flag on a fresh directory writes a legacy v1 preset config rather than a v3 subscription profile. Always pass at least one tier flag on a fresh non-interactive install.

## 2. Verify with `doctor` and restart

Run the built-in health check:

```sh
t3-auto-build doctor
```

Then **restart T3 Code** (and any open Claude Code sessions). Claude only loads `settings.json` hook registrations at session startup. Once a hook fires in a session, `doctor` reports `ok` for the guard heartbeat instead of warning that hooks have not been observed yet.

## 3. Your first `$auto-build` run

Open a thread in T3 Code and describe the task with `$auto-build`:

```text
$auto-build Add a dark-mode toggle to the settings page and add unit tests for it
```

Behind the scenes, `$auto-build` runs a structured pipeline:

1. **Preflight (Step 0):** Runs `t3-auto-build preflight` to check active quota locks, move short-on-quota pools down the model ladders, load per-repo policy (`.claude/auto-build-policy.json`), inject relevant [project lessons](project-lessons.md), and capture a Git baseline.
2. **Triage (Step 1):** Classifies complexity (`L0`–`L3`) and work shape (`Shape A` UI/multi-file vs `Shape B` algorithms/debugging).
3. **Plan & Parallel Build (Steps 2–3):** `L0`/`L1` edits go straight to a single builder. `L2`/`L3` tasks write a concise plan (`.claude/auto-build-plan.md`) and dispatch file-disjoint parallel waves across your models.
4. **Tests & Cross-Model Audit (Steps 4–5):** Runs your project's tests and linter (plus blind edge-case tests on `L2`/`L3`) and audits the diff on a **different model** than the builder. A single reproduced `BLOCKER` vetoes `APPROVED` and triggers a targeted fix round (Step 6).
5. **Summary & Bookkeeping (Step 7):** Prints a compact report (changed files, checks, audit verdict, and a `Model Trace` table) and records run telemetry via `t3-auto-build finish`.

Nothing is committed to Git unless you explicitly pass `--commit` (and even then, only after tests pass and the audit is `APPROVED`).

## 4. Plan first, then build (`--plan-only` → `--resume`)

For larger features (`L2`/`L3`), you can review or edit the plan before any source file is touched:

```text
$auto-build --plan-only Refactor the billing webhook handler to support idempotent retries
```

1. `$auto-build` writes `.claude/auto-build-plan.md` and stops with **zero code edits**.
2. Open `.claude/auto-build-plan.md`, adjust waves, contracts, or edge cases if needed, and save.
3. Start the build with:

```text
$auto-build --resume
```

`$auto-build --resume` checks your edits to the plan and builds from it.

### Pausing and switching between runs

If a provider hits a quota limit mid-run, progress is saved in `.claude/auto-build-state.json`. Starting another `$auto-build` task automatically archives the previous run into `.claude/auto-build-saved/<id>/` (keeping the 5 most recent).

```sh
# List saved runs in the current repository
t3-auto-build runs

# Inspect a specific saved run
t3-auto-build runs show <id>
```

Resume any saved run in T3 Code with `$auto-build --resume <id>`.

## 5. Everyday flags cheat sheet

Put any flags directly after `$auto-build` (for example, `$auto-build --budget --commit <task>`):

| Flag | When to use it |
|---|---|
| `--fast` | Small, low-risk edits — caps complexity at `L1` (skips planning, blind tests, and dual audit). |
| `--strict` | High-risk changes — forces `L3` rigor (plan cross-check, blind edge-case tests, parallel dual audit). |
| `--plan-only` | Write `.claude/auto-build-plan.md` and stop before editing code. |
| `--dry-run` | Show the planned model routing table without editing code. |
| `--budget` | Minimize quota spend (lighter tiers and effort levels). |
| `--review` | Test and review uncommitted changes and **edit files** to fix failures/blockers (no new build). |
| `--audit[=<lens,...>] [path] [--live=<url>]` | **Report-only** whole-project audit — never edits files or stashes an active build; writes `.claude/auto-build-audit.md` with `New`/`Open`/`Fixed` deltas. |
| `--resume [id]` | Continue an interrupted run, build a `--plan-only` plan, or resume a saved run by id. |
| `--commit` | Stage and commit automatically after tests pass and audit returns `APPROVED`. |
| `--no-audit` / `--no-tests` | Skip code audit or test execution (for copy/config-only edits). |
| `--claude-only` / `--codex-only` / `--antigravity-only` | Restrict all steps and failovers to a single provider. |

## 6. Updating and uninstalling

### Update to a newer version

```sh
npm install -g t3-auto-build@3.4.0
t3-auto-build init --yes
```

Then restart T3 Code. `init` updates only Auto Build's marked section inside `CLAUDE.md` and preserves your surrounding notes. Edited managed files are preserved unless you pass `--force` (which backs them up first).

Upgrading from `1.x` or `2.x`? Run `t3-auto-build upgrade` to migrate your config to schema v3.

### Uninstall cleanly

```sh
t3-auto-build uninstall
npm uninstall -g t3-auto-build
```

`uninstall` removes unchanged managed files, hooks, and caches (including the guard heartbeat) while preserving your custom edits, cooldowns, guard block log, and run ledger.

---

**Next:** [Routing, Subscription Plans & Policy](routing-and-plans.md) · [Safety Guards & Observability](safety-guards.md) · [Path-Scoped Project Lessons](project-lessons.md) · [CLI Reference](cli-reference.md)
