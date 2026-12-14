// On-demand reference text behind `t3-auto-build ref <topic>`, so the skill does not have to carry it.
import {
  CONFIG_FILE, COOLDOWN_FILE, LEDGER_FILE, displayPath, effectiveAllowlist, loadConfig,
} from '../hooks/_shared.mjs';
import { CliError, resolveTarget } from './paths.mjs';

export const REF_TOPICS = ['flags', 'cooldowns', 'state', 'rules', 'audit', 'all'];
/** Installed copy of RULES next to the config, so the skill reads it without the CLI on PATH. */
export const RULES_FILE = 'auto-build-rules.md';

export const RULES = `## Orchestration rules
- Isolation: Triage records the repo's test isolation rules (temporary HOME, USERPROFILE and app data dirs, no real provider CLIs such as claude, codex or agy, ...) in .claude/repo-profile.md. Every Handoff Packet (builder, tester, auditor, architect) includes them.
- Handoff Packet order: Role, Task (verbatim), Brief, Owned files and Files to read, Contract, Exit check, Rules (role + isolation), Output format.
- Contract: state only what the task asks. Each detail the orchestrator adds goes on its own \`Decided: <choice> (why)\` line, kept to the minimum and the simplest reading.
- Auditor packet: evidence only: task, contract with its \`Decided:\` lines, the run's diff and new files, test results, Builder claims. Never the orchestrator's own suspicions or findings.
- Model check: the Model Trace records the dispatched model id. A \`Model used:\` line that only names it differently (such as a display name) is fine; a different model or version is logged in Notes as a substitution.
- Contract freeze: shared behavioral contracts (signatures plus semantics) land in wave 1. A later parallel builder that needs a change reports it; only the orchestrator decides.
- Micro-patch: after fix round 2 the orchestrator may itself patch at most 10 lines, only if logged in the Model Trace and re-verified through Step 5. Otherwise, or if that check fails: save state and stop.
- Audit veto: a reproduced BLOCKER from any single auditor vetoes APPROVED. No majority vote or orchestrator override. For an unmet requirement, reproduced means the quote is in the task and the diff does not meet it.
- Builder status (orchestrator, Builder and Fixer): \`NEEDS_CONTEXT\`: supply what is missing and re-dispatch once. \`BLOCKED\`, or a second \`NEEDS_CONTEXT\`: do not audit; next ladder entry (Step 6 R1: go to R2). No entry left: save state and stop. \`DONE_WITH_CONCERNS\`: put the concerns in the Auditor packet as Builder claims.
- Scoped re-audit (after a fix round or micro-patch, only if an auditor already returned BLOCKERs; otherwise audit in full): tests and lint still run in full. Same auditor setup (a locked auditor's failover takes over its BLOCKERs); each auditor gets the task, contract, its own earlier BLOCKERs (auditor findings, not the orchestrator's), the fix's changes and new test results. Its packet also carries the scoped re-audit Auditor line. New breakage is a BLOCKER and a regression. This replaces the full-diff review; verdict format and audit veto still apply.
- Blind tests: the Step 4 Tester stays blind; its tests and their results go to the Step 5 auditors.
- Parent quota: preflight warns when the parent model's weekly quota is known and under 20%; it never changes the parent. \`config.quota.claudeUsage: false\` turns Claude quota off.
- Unverified items (orchestrator): before accepting APPROVED, check each \`UNVERIFIED:\` item by reading the named lines (read-only). Confirmed defect: BLOCKER (Step 6). Shown fine: drop it. Still unsettled: list it under \`Not checked:\`; it does not block.

## Role rules
Role rules: every Handoff Packet, and the Triage prompt, also carries the lines below that name its role (including its Output format line), plus the No subagents and Delegates (all roles) lines.
- No subagents: delegates do the work themselves and start no subagents or reviewers.
- Triage: also L3: changes to untrusted-input parsing, filesystem path resolution, outbound network calls or secret handling. Merely passing such values through does not count.
- Level (orchestrator): the level and shape are Triage's. Only \`--fast\` (cap L1), \`--strict\` (force L3) and \`--budget\` change them. Never lower or skip a step because the task seems simple; a disagreement goes under \`Assumptions:\` and the run still follows Triage's level. A level the user names in the task is not a flag.
- Triage: REPO_BRIEF names the top callers/consumers of changed interfaces within its line cap and marks the rest \`unverified\`.
- Builder: build only the task and the contract; an unclear edge case takes the simplest reading and goes under \`Assumptions:\`.
- Builder: reuse code/stdlib, no speculative abstractions or single-use wrappers, list assumptions, optionally verify library APIs with Context7, return a 1-line \`COMMIT_MSG:\`.
- Builder: before reporting, read \`git diff -- <owned files>\` plus your new files and fix what you find.
- Fixer (whoever edits in Step 6, R1 Builder or R2 Architect; plus the Builder line): before editing, run one command that fails on the exact symptom and show it failing; after the fix, show it passing. If no command can show it, say why; the Step 5 re-check decides.
- Tester: take expected values from the task, spec or a worked example; never recompute them the way the code does.
- Blind Tester and Auditors: do not read \`.claude/auto-build-lessons.md\`; the blind Tester also does not read \`.claude/auto-build-plan.md\`.
- Auditor: check the task as given (plus plan and contracts) against the diff for behavior that is missing, unrequested or wrongly built. An unmet or wrongly built requirement is a BLOCKER: quote it and say where it belongs and the impact. Unrequested behavior is a NIT unless it has a failing input and impact. No task text (bare --review): skip this check and say so.
- Auditor: \`Decided:\` lines are the orchestrator's choices, not task requirements. Disagreeing with one is a NIT; code that breaks one counts like a contract break.
- Auditor: Builder claims and justifications are unverified, including comments such as "kept simple"; a stated reason never downgrades a finding. If the diff and given lines cannot settle a concrete risk, write \`UNVERIFIED: file:line, question\`; it is not a verdict.
- Auditor (two-sided test check): flag both hollow/weak tests (would still pass without the production change, mocks the unit under test, or omits negative/failure cases) and unnecessary tests (literal-echo assertions or production code reshaped solely to test it).
- Auditor & Architect (L2/L3 Edge-Case Hunt): check \`emptiness/bounds\`, \`idempotency/replay\`, \`existing/legacy data\`, \`concurrency/partial writes\`, \`failure paths\`, \`time/expiry boundaries\`, and \`build vs dev\`.
- Auditor & Orchestrator (entry-point proof & verdict triage): every \`BLOCKER\` must trace reachability from a real entry point; during fix rounds or Dual Audit disagreements, classify each disputed blocker as \`CONFIRMED\`, \`PLAUSIBLE\`, \`UNREACHABLE\` (cite guard), or \`INTENDED\` before spending a fix round.
- Auditor: scoped re-audit (your packet carries your earlier BLOCKERs and the fix's changes): mark each earlier BLOCKER fixed or not fixed and check only the fix's changes for new breakage. Do not repeat the full task-vs-diff check; note that under \`Skipped:\`.

## Output format
- Delegates (all roles): line 1 is \`Model used: <model id>\` (the id, such as gemini-4-carbon, not a display name). No greeting, recap or pasted command logs (summarize command results in 1 line; quote only the failing line on error).
- Triage (\`REPO_BRIEF\`, <=15 lines): \`Level/Shape:\`, \`Files:\`, \`Callers:\`, \`Commands:\`, \`Risks:\`.
- Builder: line 2 is \`Status: DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT\` (any but \`DONE\`: add 1 line why), then \`Files:\` (\`path\` - 1-line change), \`Checks:\` (\`cmd\` -> pass/fail), \`Assumptions:\` (or \`none\`), \`COMMIT_MSG:\` (1 line).
- Fixer: line 2 is \`Status: DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT\` (any but \`DONE\`: add 1 line why), then \`Before: <cmd> -> <1-line failure>\` (no command can show it: \`Before: none, <why>\`), \`Fix: <file:line>\`, \`After: <cmd> -> <1-line pass>\`, \`COMMIT_MSG:\` (1 line).
- Architect (Step 2 planner only; plan file, L2 <=40 lines, L3 <=60; needs more: split the task and say so): \`## Waves\` (\`- Wave <n>: <files> - <goal>\`), \`## Contracts\`, \`## Edge cases\`, \`## Tests\`. Reply: line 2 \`Plan: <path>\`, then the wave lines (cannot write files: \`Plan: inline\`, then the plan).
- Plan checker (L3 Cross-Check, or an edited plan on --resume; read-only): only \`BLOCKER:\` and \`NIT:\` bullets, or \`none\`. Step 6 R2 Architect uses the Fixer format.
- Tester: \`Files:\`, \`Cases:\` (count + edge cases), \`Run:\` (pass/fail summary).
- Auditor (<=15 lines): line 2 is \`VERDICT: APPROVED\` or \`VERDICT: REJECTED\`, then only \`BLOCKER:\`, \`UNVERIFIED:\` and \`NIT:\` bullets, plus a \`Skipped:\` line for any check it could not run (no narrative summary). Scoped re-audit: list each fixed one as a \`FIXED:\` bullet; a not fixed one stays \`BLOCKER:\`.
- Parent (mid-run): do not narrate individual tool calls or paste raw logs; emit at most a 1-line phase note when starting a wave or stopping (\`Wave 2/3 -> <provider:model@effort> (<files>)\`).
- Parent (Step 7 report): lead with a 1-line headline (\`DONE|STOPPED|PLAN ONLY|DRY RUN|REVIEW|AUDIT · L<n> Shape <A|B> · <flags or none> · <commit or uncommitted>\`), then compact sections: \`Changes\` (\`path\` - 1-line change), \`Checks\` (1 line per command with pass/skip/fail), \`Audit\` (verdict + \`NIT:\` bullets), \`Not checked:\` and \`Assumptions:\` (each, or \`none\`), and \`Model Trace\` as a Markdown table (\`Step | Provider | Model | Effort | Notes\` for locks/failovers). Omit empty subsections.`;

function flagsText(config) {
  const providers = effectiveAllowlist(config).map(([provider, models]) =>
    `- \`--${provider.toLowerCase().replace(/\s+/g, '-')}-only\`: restrict all steps and failovers to allowlisted ${provider} models (${models.join(', ')}).`);
  return `## Inline flags
Parse all leading \`--*\` flags before routing.

Rigor and flow
- \`--fast\`: cap complexity at L1 (no planning, blind tests or dual audit).
- \`--strict\`: force L3 rigor (plan cross-check, blind edge-case tests, parallel dual audit).
- \`--plan-only\`: stop after Step 2, write the plan file and link it; no code edits. Edit the plan, then \`--resume\` builds it.
- \`--dry-run\`: run Step 0 and Step 1 (REPO_BRIEF), then output the planned routing table; no planning or edits.
- \`--review\`: skip Steps 2-3; Step 1 + Step 5 against the uncommitted diff, then Step 6 as needed (edits files to fix failures/BLOCKERs; deprecated alias \`--audit-only\`).
- \`--audit[=<lens,...>] [path] [--live=<url>]\`: report-only whole-project audit (never edits project files or stashes active build state; see \`t3-auto-build ref audit\`). Incompatible with \`--review\`, \`--commit\`, \`--plan-only\`, \`--resume\`, \`--no-audit\`. \`--live=<url>\` (opt-in, \`http://\` or \`https://\` only) inspects an already-running app via \`preview_*\`.
- \`--resume\`: continue from .claude/auto-build-state.json, skipping completed waves. \`--resume <id>\`: preflight first swaps in that saved run (the current one is saved).
- \`--commit\`: after Step 7, stage and commit (conventional message) only if tests pass and the audit is APPROVED.

Token and verification
- \`--no-audit\`: skip the Step 5 code audit (tests/lint still run unless --no-tests).
- \`--no-tests\`: skip Step 4 blind tests and the Step 5 test suite (copy, CSS, config edits).
- \`--budget\`: minimum-quota routing (Tier 1 / low effort where possible, Tier 2 low for L1-L3 builds, mid-tier auditors at medium).

Provider and cooldown
- \`--reset-cooldowns\`: run \`t3-auto-build quota clear --all\` before routing.
${providers.join('\n')}`;
}

function cooldownsText(config, configDir) {
  const scarce = config.models.filter((model) => model.scarceQuota)
    .map((model) => `${model.provider}:${model.model} [${model.pool ?? 'standard'}]`);
  return `## Cooldowns
File: \`${displayPath(configDir, COOLDOWN_FILE)}\` (shared across threads)
Scarce pools (overflow/escalation only): ${scarce.join(', ') || 'none'}

Keys: \`model:<id>\` (all hostings) | \`model:<provider>:<id>\` (that hosting) | \`provider:<p>\` | \`tier:<p>:<pool>\` (pools standard, fable, astra, third-party-claude; legacy \`tier:<p>:heavy\` is still read).
Entry: \`{ "scope": "model|provider|tier", "window": "burst|5h|weekly|custom", "until": "<ISO-8601 UTC>", "reason": "<short>", "source": "<who>" }\`. Legacy \`scope\` + \`until_utc\` entries are still read.
An unexpired entry removes every model it covers. Never retry or override it, except for the canary below.

- Plan error (not in plan, not entitled, unknown model): no cooldown; \`t3-auto-build availability mark <provider:model> plan-restricted --ttl 24h\`, then advise \`t3-auto-build sync-models\`.
- Quota is read by preflight: ladders come back ordered by pace (remaining % against time left to reset; scarce pools last, unknown keeps ladder order). A window at or below ${config.quota?.minRemainingPct ?? 3}% locks until its reset, or until a later live read shows quota again. Cache: \`${displayPath(configDir, 'auto-build-quota.json')}\`.
- Readers: Codex (\`codex app-server\`, experimental), Antigravity (\`agy -p /usage\`), Claude (\`claude -p /usage\`, saves no session; off with \`config.quota.claudeUsage: false\`, forced on with \`--claude-usage\`). A failed read is unknown.
- After a quota error: \`t3-auto-build quota check <provider:model> --on-error\` re-reads. Action \`retry\` (reset under 2 min away; it already waited): retry once. Action \`failover\`, or the same error again: next ladder entry. With no window at or below the threshold it writes a burst lock on that pool only (\`tier:<provider>:<pool>\`, ${Math.round((config.quota?.burstLockMs ?? 300000) / 60000)} min; \`burstLockMs\` 0 writes none).
- Manual lock, for a longer limit it did not record: \`t3-auto-build quota set <provider|model|provider:model> --burst|--5h|--weekly\`. --burst (429, transient, about 10 min): the model. --5h or --weekly: the provider; only a scarce pool capped: add \`--pool <pool>\`.
- CLI not on PATH: write the entry yourself with \`source: "orchestrator"\` (reset time from the error, else +10 min / +5 h / +7 days).

### recheck-via-t3 canary
For \`recheck-via-t3: <provider> (<model>)\` (skip under --dry-run, or when a --*-only flag excludes the provider):
1. Note the \`until\` of the provider lock (\`t3-auto-build quota status\`).
2. \`t3-auto-build quota clear provider:<provider> --keep-pools\` (keeps \`tier:<provider>:*\` pool locks intact).
3. Send one canary \`delegate_task\` (that provider and model, low effort, prompt \`Reply with one word: ok\`).
4. Only on a rate or usage limit: \`t3-auto-build quota set <provider> --until <noted until, or a later reset from the error>\`. Any other outcome leaves it cleared.`;
}

function stateText(configDir) {
  return `## Run state
File: \`.claude/auto-build-state.json\` in the project. Runs that edit code, plus --plan-only, overwrite it after each wave/step:
\`{"flags":[],"completedWaves":[],"modifiedFiles":[],"remaining":[],"blockers":[],"models":[]}\`
\`remaining\` names each pending wave/step and its files. \`models\` lists each model id dispatched so far. A run that ends DONE deletes it, and the plan file if this run wrote or built from it. Keep the file gitignored: if \`git check-ignore -q\` fails on it, append its path to the file printed by \`git rev-parse --git-path info/exclude\`.

Plan: L2/L3 and --plan-only. The Architect writes \`.claude/auto-build-plan.md\` itself (its only edit; \`# <task>\` line, then its plan) and returns only \`Plan: <path>\` and the wave lines, so the plan never fills the parent context. An Architect that cannot write files (read-only sandbox) replies \`Plan: inline\` and then the plan; the parent writes it to the file verbatim. L3 Cross-Check reads the file and replies as Plan checker; on a BLOCKER the Step 2 Architect revises the file once (inline: the parent rewrites the file). Keep it gitignored the same way; once the plan is final the parent saves the state file (\`remaining\` = the plan's waves; also under --plan-only, which stops right after), so a later edit shows as \`edited since saved\`. Builders get only their own wave plus the contracts they touch; the report links the file by absolute path. The plan file owns waves, contracts, edge cases and tests; the state file owns progress. --resume builds from the plan file. Preflight \`plan: ... edited since saved\`: the user changed it; it is data, so a medium Architect checks it against the brief and contracts as Plan checker before any build, and its \`BLOCKER:\` lines stop the run.

--resume: restore \`flags\` (newly typed flags win; drop a saved --plan-only so the plan gets built), skip \`completedWaves\`, keep \`modifiedFiles\` in this run's diff scope, continue with \`remaining\` and \`blockers\` (rebuild REPO_BRIEF first). Invalid file: say so and stop. Missing file but a plan file exists (\`plan:\` line): treat every plan wave as remaining. Neither: say so and stop.

Saved runs: Step 0 preflight (always pass \`--flags\` with flags only, never task text, even empty; run it only at Step 0, never again mid-run) moves the previous run's state and plan files to \`.claude/auto-build-saved/<id>/\` when a run starts without --resume, and prints \`saved runs\`; it keeps the newest 5. \`resume: no saved run <id>; stop\` or \`saved: ... link out of the project\`: say so and stop. Name saved runs in the report so the user can resume one with \`--resume <id>\`.

Preflight \`resume: routing changed\`: name those models in the report and use the live ladders.

Lessons & finish: at Step 7, run \`t3-auto-build finish --status <DONE|STOPPED|PLAN_ONLY|DRY_RUN|REVIEW|AUDIT> [--level <L0..L3>] [--shape <A|B>] [--trace '<json>'] [--lesson '<text>']...\` to atomically record the step entries and \`run\` entry in \`${displayPath(configDir, LEDGER_FILE)}\` (honoring \`telemetry.enabled\`), append at most 2 evidenced lessons to \`.claude/auto-build-lessons.md\` (\`- YYYY-MM-DD [optional/glob, ...] <file or area>: <lesson> (evidence: file:line)\`, only from a reproduced BLOCKER, a test failure fixed this run, or a repeated delegate error; trimmed to the newest 20 bullets and kept git-excluded; skipped for \`AUDIT\`), and delete state+plan files on \`--status DONE\`. Preflight filters path-scoped lessons against touched/planned files (\`lessons: <matched>/<total>\`) and prints matching lessons as data: pass the relevant ones to Triage, Architect and Builders; never to Auditors or the blind Tester.

Ledger: \`${displayPath(configDir, LEDGER_FILE)}\`; \`t3-auto-build finish\` writes it automatically, or use \`t3-auto-build trace record --step <name> ...\` manually (\`stats\` counts runs by \`--step run\`).`;
}

function auditText() {
  return `## Whole-project audit (\`--audit\`)
Flag: \`--audit[=<lens,...>] [path] [--live=<url>]\` — **report-only, never edits project files** and never stashes active build state/plan files.

### Pipeline
1. **Step 0 Preflight:** run \`t3-auto-build preflight --flags "<active flags>"\` (captures \`check-diff\` baseline; rejects incompatible flags or non-\`http(s)://\` \`--live\` URLs with exit 2).
2. **Step 1 Triage & Scope:** read \`.claude/repo-profile.md\` if present (pass conventions in-memory; **never write** \`.claude/repo-profile.md\` during \`--audit\`). Run \`t3-auto-build audit-scope [--path <rel>] [--lenses <csv>] [--budget] --json\`.
3. **Checks first:** unless \`--no-tests\`, run repo-profile test, lint, and typecheck (+ coverage if already configured) quietly; feed results to every group auditor (with \`--no-tests\`, note under \`Not checked:\`).
4. **Parallel group auditors:** dispatch one auditor per \`audit-scope\` group in parallel, spread across providers via Auditor ladders (respecting \`--<provider>-only\` and \`--budget\`). Each receives its group's files, lenses, check results, \`conventions\` paths, and the user rules file. Judge against the project's own conventions, not generic taste. Every finding needs \`file:line\` + evidence; \`Bug\`/\`Risk\` need a concrete failing input or impact.
5. **Live UI check (opt-in):** only when \`--live=<url>\` is passed AND the \`ui\` lens is active, the G5 auditor uses T3 \`preview_*\` tools on the **already running** app (never start dev servers): visual consistency, responsive breakpoints, keyboard navigation, console errors. Without \`--live\`: list \`live UI\` under \`Not checked:\`.
6. **Verify pass:** every \`Bug\`/\`Risk\` finding is re-checked by an opposite-provider Auditor at \`medium\` effort (one-provider mode: a different model, noted). Not reproduced -> downgrade to \`Confidence: Low\` prefixed \`UNVERIFIED:\`. Disproved -> drop and increment \`dropped\`.
7. **Merge pass:** top eligible Auditor at \`medium\` dedupes, ranks, and writes \`.claude/auto-build-audit.next.json\` (\`{ schemaVersion: 1, scope, lenses, skipped, coverage, checks, models, dropped, liveUiChecked?, findings: [{ severity: "Bug"|"Risk"|"Improvement", confidence: "High"|"Medium"|"Low", effort: "S"|"M"|"L", lens, file, line, title, evidence, fix }] }\`) so an interrupted audit never clobbers the prior baseline. Set \`liveUiChecked: true\` when \`--live=<url>\` ran.
8. **Render & Read-only check:** run \`t3-auto-build audit-report\` (validates schema, computes SHA-256 fingerprints, rotates \`.json\` -> \`.prev.json\`, writes \`<=100\`-line \`.claude/auto-build-audit.md\` with \`New\`/\`Open\`/\`Fixed\` delta). Then run \`t3-auto-build check-diff --baseline '<preflight baseline JSON>' --owned .claude/auto-build-audit.md,.claude/auto-build-audit.json,.claude/auto-build-audit.prev.json,.claude/auto-build-audit.next.json\` — any other change stops the run as \`STOPPED\` listing the files.
9. **Step 7 Finish:** run \`t3-auto-build finish --status AUDIT --trace '<json>'\` (never deletes build state/plan or writes lessons).

### 12 Lenses
- Always on: \`correctness\` (logic, error handling, concurrency, edge cases), \`security\` (secrets, committed \`.env\`/keys, unsafe defaults, injection), \`tests\` (gaps, weak assertions, flakiness), \`maintainability\` (dead code, duplication, complex/long functions, naming).
- Detected: \`ui\` (accessibility, loading/empty/error states, consistency), \`cli\` (help, errors, exit codes), \`api\` (contracts, breaking changes), \`performance\` (hot paths, memory, renders), \`deps\` (offline only: lockfile, unpinned/unused deps), \`data\` (migrations, schema drift, unbounded queries), \`docs\` (README/docs vs real CLI/setup), \`ops\` (CI, Docker, env handling).

### Follow-up
\`$auto-build fix audit findings 1,3\` passes the selected rows from \`.claude/auto-build-audit.md\` to Triage as part of a normal build run.`;
}

/** Reference text for one topic, with this installation's paths and models. */
export function getReference(topic, { configDir = resolveTarget() } = {}) {
  if (!REF_TOPICS.includes(topic)) {
    throw new CliError(`unknown ref topic "${String(topic).slice(0, 40)}"; use ${REF_TOPICS.join(', ')}`, 2);
  }
  const config = loadConfig(configDir);
  const sections = {
    flags: () => flagsText(config),
    cooldowns: () => cooldownsText(config, configDir),
    state: () => stateText(configDir),
    rules: () => RULES,
    audit: () => auditText(),
  };
  const wanted = topic === 'all' ? Object.keys(sections) : [topic];
  const body = wanted.map((name) => sections[name]()).join('\n\n');
  return topic === 'all' ? `Config: \`${displayPath(configDir, CONFIG_FILE)}\`\n\n${body}` : body;
}
