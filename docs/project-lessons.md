# Path-Scoped Project Lessons

`.claude/auto-build-lessons.md` stores short, project-specific rules learned from past runs so `$auto-build` does not repeat the same mistakes.

Starting in **v3.4.0**, lessons can be **path-scoped** with glob patterns so `preflight` only injects the rules relevant to the files you are actually touching — keeping prompts sharp and avoiding token waste.

## Global vs. path-scoped lessons

Plain bullet lines remain **global** (injected on every run). Add a leading bracketed glob list to scope a lesson to specific files or directories:

```markdown
# Auto Build Lessons

- Always run `npm test` before finishing; never skip Windows path normalization.
- 2026-12-10 [hooks/**] Never import from `lib/` inside `hooks/*.mjs`; hooks must stay self-contained.
- 2026-12-12 [test/**, lib/policy.mjs] Avoid concrete user paths or real email addresses in fixtures; use `@users.noreply.github.com`.
- [applies-to: bin/cli.mjs, lib/install/**] Keep zero runtime dependencies (`node:*` built-ins only, Node >=22).
```

### Supported scope syntaxes

All three formats are recognized (with an optional leading `YYYY-MM-DD ` date):

1. **Bracket shorthand:** `- [hooks/**, lib/policy.mjs] <lesson text>`
   *(Each item must contain a path/glob character such as `/`, `*`, `?`, or `.` so ordinary tags like `[note]` stay global.)*
2. **Explicit bracket prefix:** `- [applies-to: hooks/**, lib/policy.mjs] <lesson text>`
3. **Inline prefix:** `- applies-to: hooks/**, lib/policy.mjs — <lesson text>` (also accepts `|` or `;` as separator)

### Glob matching rules

Scoping uses the same linear-time relative glob matcher as `.claude/auto-build-policy.json`:

- `*` matches any characters within a single path segment (for example, `test/*.test.mjs`).
- `?` matches a single character within a segment.
- `**` matches zero or more path segments (for example, `hooks/**`, `src/**/auth/*.ts`).
- Paths must be relative (no leading `/`, drive letters, or `..` segments).

## How `preflight` filters lessons

When `$auto-build` runs `t3-auto-build preflight`:

1. It collects active paths from:
   - Modified and untracked files in `git status`
   - Concrete file paths referenced in `.claude/auto-build-plan.md` (read safely without following symlinks)
2. Every **global** lesson is always included.
3. Each **scoped** lesson is included only if at least one active path matches one of its globs.
4. When no files are modified or planned yet, `preflight` falls back to global lessons only.
5. Output reports the exact match ratio: `lessons: <matched>/<total>`.

> [!NOTE]
> **Blind verification stays blind:** By design, the Step 4 blind Tester and Step 5 Auditors do **not** read `.claude/auto-build-lessons.md` — lessons guide the orchestrator and builders while reviewers stay independent.

## Managing lessons from the CLI

### Inspecting lessons

```sh
t3-auto-build lessons
```

`t3-auto-build lessons` prints each lesson tagged with `[global]` or its `[scope]` globs. Pass `--json` for machine-readable output.

### Recording a lesson during `finish`

`t3-auto-build finish` (Step 7) accepts up to two `--lesson` flags per run and automatically normalizes dates and scopes:

```sh
t3-auto-build finish --status DONE --level L2 --shape A \
  --lesson "[hooks/**] Keep regexes linear-time; avoid nested quantifiers around optional quotes."
```

*(If a lesson starts with `--`, pass it inline as `--lesson="--flag ..."`.)*

### Clearing lessons

```sh
t3-auto-build lessons clear
```

## Writing high-signal lessons

**Good lessons** (specific, actionable, hard to guess from the code alone):
- `- [hooks/**] Never import from lib/ inside hooks/*.mjs; package tests fail if hooks depend on lib/.`
- `- [src/db/**] All migrations must be idempotent and use IF NOT EXISTS.`
- `- [test/**] Use @users.noreply.github.com or @localhost in test fixtures to satisfy sanitize tests.`

**Noisy lessons to avoid:**
- Generic advice (`"Write clean code and add tests"`) — wastes tokens on every run.
- Temporary one-off task notes (`"Remember to rename foo to bar in PR #12"`).

---

**See also:** [Getting Started](getting-started.md) · [Routing & Plans](routing-and-plans.md) · [Safety Guards & Observability](safety-guards.md) · [CLI Reference](cli-reference.md)
