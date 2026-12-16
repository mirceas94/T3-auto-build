# CLI Reference & Troubleshooting

Every command supports `--target <dir>` (default: `$CLAUDE_CONFIG_DIR`, else `~/.claude`), `-h` / `--help`, and `-v` / `--version`.

## Setup & maintenance

| Command | Description | Common flags |
|---|---|---|
| `t3-auto-build init` | Install or update config, skill, commands, and hooks | `--claude-tier`, `--codex-tier`, `--antigravity-tier`, `--parent <sonnet\|opus\|fable>`, `--yes`, `--force`, `--reset-ladders`, `--probe`, `--allow-usage-credits`, `--allow-fast-modes`, `--verified-org`, `--skill-targets <auto\|none\|list>`, `--modules <name>`, `--compaction <1-100>` |
| `t3-auto-build upgrade` | Migrate a legacy v1 or v2 config to schema v3 | `--yes` |
| `t3-auto-build doctor` | Verify install, hooks, Claude Code `PreSkillShellCommand` gate, guard heartbeat, policy, and drift | `--fix`, `--yes`, `--cwd <dir>` |
| `t3-auto-build uninstall` | Remove unchanged managed files, hooks, and caches (preserves custom edits, cooldowns, guard block log, and ledger) | `--target <dir>` |

```sh
# Fresh non-interactive install
t3-auto-build init --claude-tier max --codex-tier plus --antigravity-tier pro --yes

# Repair missing hook wiring or stale generated files
t3-auto-build doctor --fix --yes
```

## Routing, quota & availability

| Command | Description | Common flags |
|---|---|---|
| `t3-auto-build preflight` | One-call startup check: locks, quota-ordered ladders, repo policy, scoped lessons, Git baseline, and resume state | `--flags "<text>"`, `--cwd <dir>`, `--refresh`, `--json` |
| `t3-auto-build status` | Unified read-only summary (versions, tiers, quota, locks, drift, guard heartbeat & 7d blocks, runs, lessons, 30d stats) | `--cwd <dir>`, `--refresh`, `--json` |
| `t3-auto-build check-models` | Inspect model availability and discovered drift (uses 12h cache) | `--refresh`, `--probe-scarce`, `--recheck-locks`, `--json` |
| `t3-auto-build sync-models` | Probe and sync allowlists, or promote discovered drift | `--apply`, `--dry-run`, `--auto`, `--refresh`, `--probe-scarce`, `--providers <csv>`, `--force` |
| `t3-auto-build availability status` | Show availability cache age, model status, and drift counts | – |
| `t3-auto-build availability mark <ref> <status>` | Manually mark a model (e.g. `plan-restricted`) | `--ttl <1m..30d>` (default `24h`), `--reason <text>` |
| `t3-auto-build quota status` | Show active cooldown locks and prune expired ones | – |
| `t3-auto-build quota check [subject]` | Read remaining quota for a provider or `provider:model` | `--refresh`, `--on-error`, `--claude-usage`, `--json` |
| `t3-auto-build quota set <subject>` | Manually lock a provider, model, or scarce pool | `--burst` \| `--5h` \| `--weekly`, `--pool <name>`, `--until <iso\|dur>`, `--reason <text>` |
| `t3-auto-build quota clear [subject]` | Clear cooldown locks | `--all`, `--keep-pools` |

```sh
# Preview preflight routing for a codex-only dry run
t3-auto-build preflight --flags "--codex-only --dry-run"

# Preview discovered model promotions without writing
t3-auto-build sync-models --apply --dry-run
```

## Verification, audits & lifecycle

| Command | Description | Common flags |
|---|---|---|
| `t3-auto-build check-plan` | Validate `.claude/auto-build-plan.md` (line cap, required headings, wave disjointness) | `--cwd <dir>`, `--level <L2\|L3>`, `--json` |
| `t3-auto-build check-diff` | Verify `git status` changes stay within `--owned` paths and baseline | `--cwd <dir>`, `--owned <paths>` (required, repeatable), `--baseline <file\|json>`, `--json` |
| `t3-auto-build audit-scope` | Detect project lenses, auditor groups, coverage partitions, and conventions for `--audit` | `--cwd <dir>`, `--path <rel>`, `--lenses <csv>`, `--budget`, `--json` |
| `t3-auto-build audit-report` | Validate/promote `.claude/auto-build-audit.next.json` and render `.claude/auto-build-audit.md` | `--cwd <dir>`, `--json` |
| `t3-auto-build finish` | Step 7 bookkeeping: record traces, append up to 2 lessons, clean completed run state | `--status <state>`, `--cwd <dir>`, `--level <L0..L3>`, `--shape <A\|B>`, `--trace <json>`, `--lesson <text>`, `--json` |
| `t3-auto-build runs [list\|show <id>\|clean]` | Inspect or prune `.claude/auto-build-saved/` runs (default: `list`) | `--cwd <dir>`, `--json` |
| `t3-auto-build lessons [list\|clear]` | Inspect or clear `.claude/auto-build-lessons.md` (default: `list`) | `--cwd <dir>`, `--json` |
| `t3-auto-build trace record [json]` | Append one step to the run ledger | `--step`, `--model`, `--provider`, `--outcome`, `--level`, `--shape`, `--effort`, `--duration` |
| `t3-auto-build stats` | Summarize the run ledger | `--days <n>` (default `30`), `--json` |
| `t3-auto-build ref <topic>` | Print on-demand reference text (`flags`, `cooldowns`, `state`, `rules`, `audit`, `all`) | – |

## Key files on disk

### Global config dir (`~/.claude/` or `$CLAUDE_CONFIG_DIR`)

- `auto-build.config.json` — your v3 subscription tiers, allowlists, ladders, and quota settings
- `auto-build-cooldowns.json` — shared quota/cooldown locks across threads
- `auto-build-availability.json` — 12-hour model availability & drift cache
- `auto-build-quota.json` — short-TTL live quota cache
- `auto-build-guard-seen.json` — guard heartbeat (last observed hook firing)
- `auto-build-guard.jsonl` (+ `.1`) — rotated, secret-redacted guard block log
- `auto-build-ledger.jsonl` (+ `.1`) — local run telemetry for `stats`
- `auto-build-rules.md` — installed copy of `t3-auto-build ref rules`

### Per-repository (`.claude/` inside your project)

- `.claude/auto-build-policy.json` — optional committed tightening-only repo policy
- `.claude/auto-build-lessons.md` — global and path-scoped project lessons
- `.claude/auto-build-plan.md` — active L2/L3 wave plan
- `.claude/auto-build-state.json` — active resumable run state
- `.claude/auto-build-saved/<id>/` — archived prior runs (newest 5 kept)
- `.claude/auto-build-audit.md` — whole-project `--audit` report

## Troubleshooting

### `doctor` warns that hooks have never been observed firing
Claude Code and T3 Code load `~/.claude/settings.json` only at startup. Restart T3 Code (or open a fresh Claude session) and run any tool call — `auto-build-guard-seen.json` updates automatically on the first hook invocation.

### `doctor` warns about a missing provider CLI or optional tool (`rg` / `sg`)
Informational warnings exit with code `0` and do not stop `$auto-build` from working. If you use a provider only inside T3 Code (without its standalone CLI on `PATH`), the warning is expected.

### Probes fail or hit API billing unexpectedly
If `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` is exported in your shell environment, `claude` / `codex` CLIs may route probes through your pay-as-you-go API account instead of your subscription. Unset those env vars in your interactive shell when using subscription tiers.

### A provider recovered early from a quota limit
Run `t3-auto-build quota check --refresh` (which lifts expired/recovered locks automatically) or clear it manually with `t3-auto-build quota clear <provider>`.

### `PreSkillShellCommand` is not wired in `settings.json`
`PreSkillShellCommand` is intentionally gated to Claude Code `>= 2.1.332` so older installations do not receive unrecognized hook event keys. After upgrading Claude Code, run `t3-auto-build init --yes` (or `t3-auto-build doctor --fix`) and restart your session.

---

**See also:** [Getting Started](getting-started.md) · [Routing & Plans](routing-and-plans.md) · [Safety Guards & Observability](safety-guards.md) · [Path-Scoped Project Lessons](project-lessons.md)
