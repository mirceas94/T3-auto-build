# Routing, Subscription Plans & Policy

`t3-auto-build` routes each step of a coding task across the subscriptions you already pay for — **Claude**, **Codex**, and **Antigravity** — balancing capability, remaining quota, and provider diversity.

## Subscription tiers

Pass your plan for each provider during `t3-auto-build init` (`--claude-tier`, `--codex-tier`, `--antigravity-tier`). Use `none` for providers you do not subscribe to.

| Provider | Tier | CLI | Standard models | Scarce overflow | Max parallel |
|---|---|---|---|---|---|
| **Claude** | `none` / `free` | no | – | – | 0 |
| **Claude** | `pro`, `team-standard` | yes | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` | – | 1 |
| **Claude** | `max`, `team-premium` | yes | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` | `claude-fable-5-2` | 2 |
| **Claude** | `ultra` | yes | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` | `claude-fable-5-2` | 3 |
| **Claude** | `api` *(requires `--allow-usage-credits`)* | yes | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` | `claude-fable-5-2` | 3 |
| **Codex** | `none` | no | – | – | 0 |
| **Codex** | `free`, `go` | yes | `gpt-6-luna` | – | 1 |
| **Codex** | `plus` | yes | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna` | `gpt-6.2-astra`, `gpt-6-astra` | 1 |
| **Codex** | `pro-100`, `pro-200`, `business` | yes | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna` | `gpt-6.2-astra`, `gpt-6-astra` | 2 |
| **Codex** | `pro-500`, `api` *(requires `--allow-usage-credits`)* | yes | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna` | `gpt-6.2-astra`, `gpt-6-astra` | 3 |
| **Antigravity** | `none` | no | – | – | 0 |
| **Antigravity** | `free`, `plus` | yes | `gemini-4-hydrogen` | – | 1 |
| **Antigravity** | `pro-trial` | yes | `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | – | 1 |
| **Antigravity** | `pro`, `ultra-5x` | yes | `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | `claude-sonnet-5-5`, `claude-opus-5-5` | 2 |
| **Antigravity** | `ultra-20x` | yes | `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon` | `claude-sonnet-5-5`, `claude-opus-5-5` | 3 |

> [!TIP]
> Total parallel builders equal the sum of `Max parallel` across your eligible providers, capped at **6**.

### Example setups

```sh
# Claude Max + Codex Plus + Antigravity Pro (5 parallel builders)
t3-auto-build init --claude-tier max --codex-tier plus --antigravity-tier pro --yes

# Claude Pro + Codex Plus only (2 parallel builders)
t3-auto-build init --claude-tier pro --codex-tier plus --antigravity-tier none --yes

# Rebuild ladders from the latest catalog after an upgrade (backs up config first)
t3-auto-build init --reset-ladders --yes
```

## How capability-ranked ladders work

Every model has a capability band per role (`3` frontier, `2` strong, `1` fallback, `0` last resort, or excluded). Providers rotate within the same band, while scarce overflow pools (`fable`, `astra`, `third-party-claude`) stay at the end as backup:

- **Triage / Command runner:** fast models (`claude-haiku-5-5`, `gpt-6-luna`, `gemini-4-hydrogen`).
- **Planner / Architect:** frontier planners (`claude-opus-5-5`, `gpt-6.3-astra`, `gemini-4-carbon`, `gemini-4-neon`).
- **Builder A (Shape A — UI, multi-file, refactors):** leads with `claude-opus-5-5` and `gpt-6.3-astra`.
- **Builder B (Shape B — algorithms, debugging, parsers):** leads with `gpt-6.3-astra`, `gemini-4-neon`, `claude-sonnet-5-5`, `gpt-6.2-sol`, and `claude-opus-5-5`.
- **Auditor:** prefers a **different provider/model** from the builder (`claude-opus-5-5`, `gpt-6.1-sol`, `gemini-4-carbon`). `gemini-4-carbon` plans and audits only — it never builds or runs tests.

### Parent model (`--parent`)

`--parent <sonnet|opus|fable>` is opt-in. `init` writes `model` and `effortLevel` into `~/.claude/settings.json` only when you explicitly pass `--parent` (preserving your existing settings otherwise):

- `pro` / `team-standard`: supports `sonnet` (default) or `opus`.
- `max` / `ultra` / `team-premium` / `api`: supports `sonnet`, `opus` (default), or `fable` (`claude-fable-5-2`).

### Cross-hosted overflow

Antigravity `pro` and `ultra-*` plans include third-party Claude overflow (`antigravity:claude-sonnet-5-5`, `antigravity:claude-opus-5-5`). Because these share a separate scarce pool (`third-party-claude`), routing to them requires an explicit provider prefix (`antigravity:claude-opus-5-5`) so a Claude-side lock does not accidentally redirect to Antigravity or vice versa.

## Quota awareness and cooldowns

Before every run, `t3-auto-build preflight` checks remaining quota and scores each pool by **pace** (remaining percentage relative to time left until reset). Ladders keep their configured order, except that a pool scoring under 50 drops one capability band. Any window at or below `3%` (`quota.minRemainingPct`) is locked until its reset time and lifted automatically if a later live read shows quota restored.

### Common quota commands

```sh
# Unified read-only snapshot (versions, tiers, quota, locks, guard stats, 30d runs)
t3-auto-build status

# Refresh live quota windows
t3-auto-build status --refresh
t3-auto-build quota check --refresh

# View active cooldown locks (and drop expired ones)
t3-auto-build quota status

# Manually lock a provider for 5h or a specific scarce pool
t3-auto-build quota set codex --5h --reason "hit 5h cap"
t3-auto-build quota set antigravity:claude-opus-5-5 --pool third-party-claude --5h

# Clear a single provider's locks or all locks
t3-auto-build quota clear codex
t3-auto-build quota clear --all
```

If you prefer not to query Claude usage (`claude -p /usage`), set `"quota": { "claudeUsage": false }` in `~/.claude/auto-build.config.json`.

## Availability cache and model drift

`t3-auto-build` maintains a 12-hour availability cache (`~/.claude/auto-build-availability.json`) so routing skips models that are restricted on your account or temporarily unavailable.

```sh
# Inspect availability status without probing
t3-auto-build availability status

# Probe standard models (only when cache is stale, or force with --refresh)
t3-auto-build check-models
t3-auto-build check-models --refresh

# Preview newer models discovered in provider CLIs without writing
t3-auto-build sync-models --apply --dry-run

# Apply discovered model promotions
t3-auto-build sync-models --apply

# Manually mark a model as plan-restricted for 24h
t3-auto-build availability mark antigravity:claude-opus-5-5 plan-restricted --ttl 24h
```

## Per-repository policy (`.claude/auto-build-policy.json`)

For sensitive repositories, you can commit a **tightening-only** policy file at `.claude/auto-build-policy.json`. It can only raise rigor or lower concurrency — it can never weaken guards, relax user flags, or change allowlists.

```json
{
  "minLevel": "L2",
  "maxParallelBuilders": 2,
  "strictPaths": [
    "hooks/**",
    "lib/policy.mjs",
    "src/auth/**"
  ],
  "requireDualAudit": true
}
```

| Field | Allowed values | Effect |
|---|---|---|
| `minLevel` | `"L1"`, `"L2"`, `"L3"` | Floors Triage complexity upward (never lowers it). |
| `maxParallelBuilders` | Integer `1`–`6` | Caps parallel builder waves below your global config limit. |
| `strictPaths` | Array of relative globs (max 100) | Any modified file matching a glob automatically escalates the run to `L3`. |
| `requireDualAudit` | `true` / `false` | Forces a parallel two-model audit on Step 5. |

Validate your policy at any time with `t3-auto-build preflight` or `t3-auto-build doctor`.

## Custom catalog overrides

If a provider launches a new model before `t3-auto-build` ships a catalog update, you can declare it in `<config dir>/catalog.overrides.json` (the config dir is `~/.claude` by default) (see [README.md](../README.md#catalog-overrides) for the full override schema).

---

**See also:** [Getting Started](getting-started.md) · [Safety Guards & Observability](safety-guards.md) · [Path-Scoped Project Lessons](project-lessons.md) · [CLI Reference](cli-reference.md)
