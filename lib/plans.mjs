// Subscription catalog and ladder resolution. Pure: no fs, no child_process.
import { MODELS, POOLS, PROVIDERS, RETIRED_MODELS, deepFreeze, matchRetired, normalizeName } from '../hooks/_catalog.mjs';

export { MODELS, POOLS, PROVIDERS, RETIRED_MODELS, matchRetired };

export const PARENTS = { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' };

const DISPLAY = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const PARENT_EFFORT = 'medium';
const MAX_BUILDERS = 6;

// Builder A takes UI and multi-file work (Shape A); Builder B takes algorithms and debugging (Shape B).
const SLOTS = ['triage', 'planner', 'builderA', 'builderB', 'tester', 'auditor'];

// Capability band per slot (SLOTS order), from 2026-12 benchmarks and vendor guidance:
// 3 frontier, 2 strong, 1 fallback, 0 last resort, null never. Models in one band count as tied.
const BANDS = {
  'claude-haiku-5-5': [3, 0, 0, 0, 0, 0],
  'claude-sonnet-5-5': [1, 2, 2, 3, 3, 2],
  'claude-opus-5-5': [0, 3, 3, 3, 2, 3],
  'claude-fable-5-2': [0, 3, 3, 3, 0, 3],
  'gpt-6-luna': [3, 0, 0, 0, 0, 0],
  'gpt-6.1-terra': [2, 0, 1, 1, 1, 0],
  // 6.1 Sol audits ahead of 6.2: both 6.2 models are worse at reporting blockers.
  'gpt-6.1-sol': [1, 2, 2, 2, 3, 3],
  'gpt-6.2-sol': [1, 2, 2, 3, 3, 2],
  'gpt-6-astra': [0, 1, 0, 0, 0, 2],
  'gpt-6.2-astra': [0, 3, 2, 3, 1, 2],
  // Carbon plans and audits; it is too slow to build or test.
  'gemini-4-carbon': [null, 3, null, null, null, 3],
  'gemini-4-neon': [1, 3, 2, 3, 3, 2],
  'gemini-4-hydrogen': [3, 1, 1, 2, 2, 1],
};

// Per-model effort overrides ("*" = every role). Planners default to high; the skill sets the rest by level.
const EFFORT = {
  // Fable ends turns early below high.
  'claude-fable-5-2': { '*': 'high' },
  // Antigravity defaults Gemini to medium, where Neon and Hydrogen lose 5-10 index points.
  'gemini-4-neon': { builder: 'high', tester: 'high' },
  'gemini-4-hydrogen': { builder: 'high', tester: 'high' },
};

const BANDS_BY_NAME = new Map(Object.entries(BANDS).map(([id, row]) => [normalizeName(id), row]));
const LADDER_SLOT = {
  tier1: 'triage', commandRunner: 'triage', builderA: 'builderA', builderB: 'builderB', testerA: 'tester',
  testerB: 'tester', auditorA: 'auditor', auditorB: 'auditor', architect: 'planner', dualAudit: 'auditor',
};

/** A model's capability band in a ladder (id or display name), or null when the catalog has none. */
export function ladderBand(model, ladder) {
  return BANDS_BY_NAME.get(normalizeName(model))?.[SLOTS.indexOf(LADDER_SLOT[ladder])] ?? null;
}

const modelOf = (ref) => ref.split(':')[1].split('@')[0];
const bandOf = (ref, slot) => BANDS[modelOf(ref)][SLOTS.indexOf(slot)];

function effortOf(id, slot) {
  const role = slot.startsWith('builder') ? 'builder' : slot;
  const own = EFFORT[id] ?? {};
  return own[role] ?? own['*'] ?? (role === 'planner' ? 'high' : null);
}

const NO_WINDOWS = { fiveHour: false, weekly: false, subCaps: {} };

/** Cross-hosted, or from a capped pool: overflow/escalation only. Takes "provider:model[@effort]". */
function isOverflow(ref) {
  const [provider, rest] = ref.split(':');
  const { provider: native, scarceQuota } = MODELS[rest.split('@')[0]];
  return native !== provider || scarceQuota;
}

/** Capability order: standard pools first, then by band; a stable sort keeps ties in roster order. */
const byBand = (slot) => (a, b) => Number(isOverflow(a)) - Number(isOverflow(b)) || bandOf(b, slot) - bandOf(a, slot);

function tierLadders(provider, models) {
  return Object.fromEntries(SLOTS.map((slot) => {
    const refs = models.map((m) => `${provider}:${m.model}`).filter((ref) => bandOf(ref, slot) != null);
    return [slot, refs.sort(byBand(slot)).map((ref) => {
      const effort = effortOf(modelOf(ref), slot);
      return effort ? `${ref}@${effort}` : ref;
    })];
  }));
}

function tier(provider, id, label, {
  ids = [], cross = [], builders = 0, warning, usageBilled = false, windows, subCaps = {}, parent, parentOptions = [],
} = {}) {
  const entry = (name, overrides) => {
    const { family, version, pool, scarceQuota } = MODELS[name];
    return { provider, model: name, pool, scarceQuota, family, version, ...overrides };
  };
  const models = [
    ...ids.map((name) => entry(name)),
    ...cross.map((name) => entry(name, { pool: 'third-party-claude', scarceQuota: true })),
  ];
  const cliSupported = models.length > 0;
  return {
    id,
    label,
    cliSupported,
    warning: warning ?? (cliSupported ? null : `no ${DISPLAY[provider]} subscription selected`),
    usageBilled,
    windows: windows ?? (cliSupported ? { fiveHour: true, weekly: true, subCaps } : NO_WINDOWS),
    parentDefault: parent ? { model: parent, effort: PARENT_EFFORT } : null,
    parentOptions,
    models,
    maxParallelBuilders: builders,
    ladders: tierLadders(provider, models),
  };
}

const API = { usageBilled: true, windows: NO_WINDOWS, warning: 'API usage is billed per token' };

// shortcut: builder counts and quota windows are estimates, tune when providers publish per-tier limits.
function claudeTiers() {
  const base = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
  const all = [...base, 'claude-fable-5-2'];
  const two = ['sonnet', 'opus'];
  const three = [...two, 'fable'];
  const make = (id, label, options) => tier('claude', id, label, options);
  return [
    make('none', 'No Claude plan'),
    make('free', 'Claude Free', { warning: 'Claude Code requires Pro or higher (or api)' }),
    make('pro', 'Claude Pro', { ids: base, parent: 'sonnet', parentOptions: two, builders: 1 }),
    make('max', 'Claude Max', { ids: all, parent: 'opus', parentOptions: three, builders: 2, subCaps: { fable: 'weekly' } }),
    make('ultra', 'Claude Ultra', { ids: all, parent: 'opus', parentOptions: three, builders: 3, subCaps: { fable: 'weekly' } }),
    make('team-standard', 'Claude Team Standard', { ids: base, parent: 'sonnet', parentOptions: two, builders: 1 }),
    make('team-premium', 'Claude Team Premium', {
      ids: all, parent: 'opus', parentOptions: three, builders: 2, subCaps: { fable: 'weekly' },
    }),
    make('api', 'Claude API', { ...API, ids: all, parent: 'opus', parentOptions: three, builders: 3 }),
  ];
}

function codexTiers() {
  const base = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol'];
  const all = [...base, 'gpt-6-astra', 'gpt-6.2-astra'];
  // Free and Go get only Luna, in the desktop app.
  const starter = ['gpt-6-luna'];
  const make = (id, label, options) => tier('codex', id, label, options);
  const full = (id, label, builders) => make(id, label, { ids: all, builders, subCaps: { astra: 'weekly' } });
  return [
    make('none', 'No Codex plan'),
    make('free', 'ChatGPT Free', { ids: starter, builders: 1 }),
    make('go', 'ChatGPT Go', { ids: starter, builders: 1 }),
    full('plus', 'ChatGPT Plus', 1),
    full('pro-100', 'ChatGPT Pro $100', 2),
    full('pro-200', 'ChatGPT Pro $200', 2),
    full('pro-500', 'ChatGPT Pro $500', 3),
    full('business', 'ChatGPT Business', 2),
    make('api', 'OpenAI API', { ...API, ids: all, builders: 3 }),
  ];
}

function antigravityTiers() {
  // Free and Google AI Plus get only Hydrogen.
  const base = ['gemini-4-hydrogen'];
  const all = [...base, 'gemini-4-neon', 'gemini-4-carbon'];
  const make = (id, label, options) => tier('antigravity', id, label, options);
  const withClaude = (id, label, builders) => make(id, label, {
    ids: all, cross: ['claude-sonnet-5-5', 'claude-opus-5-5'], builders, subCaps: { 'third-party-claude': 'weekly' },
  });
  return [
    make('none', 'No Antigravity plan'),
    make('free', 'Antigravity Free', { ids: base, builders: 1 }),
    make('plus', 'Google AI Plus', { ids: base, builders: 1 }),
    make('pro-trial', 'Google AI Pro (trial)', { ids: all, builders: 1 }),
    withClaude('pro', 'Google AI Pro', 2),
    withClaude('ultra-5x', 'Google AI Ultra 5x', 2),
    withClaude('ultra-20x', 'Google AI Ultra 20x', 3),
  ];
}

const byId = (tiers) => Object.fromEntries(tiers.map((t) => [t.id, t]));

export const CATALOG = deepFreeze({ claude: byId(claudeTiers()), codex: byId(codexTiers()), antigravity: byId(antigravityTiers()) });

/** The provider's cheapest (best triage band) standard-pool model among ids, else null. */
export function cheapestModel(provider, ids) {
  // Models without a triage band rank last, in the given order.
  const rank = (id) => BANDS[id]?.[0] ?? -1;
  return ids.filter((id) => !MODELS[id]?.scarceQuota).sort((a, b) => rank(b) - rank(a))[0] ?? null;
}

export function getTier(provider, tierId) {
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}"; expected one of ${PROVIDERS.join(', ')}`);
  if (!Object.hasOwn(CATALOG[provider], tierId)) {
    throw new Error(`unknown ${provider} tier "${tierId}"; expected one of ${Object.keys(CATALOG[provider]).join(', ')}`);
  }
  return CATALOG[provider][tierId];
}

/** Native ids are bare in resolved ladders; cross-hosted ones keep their "provider:" prefix. */
function ladderEntry(ref) {
  const [provider, rest] = ref.split(':');
  return MODELS[rest.split('@')[0]].provider === provider ? rest : ref;
}

/**
 * All providers' entries in capability order: standard pools first, then by band. Inside a band, providers take
 * turns, beginning at lists[start], so tied models from different providers alternate.
 */
function merge(lists, slot, start) {
  const keyed = lists.flatMap((list, i) => {
    const turn = (i - start + lists.length) % lists.length;
    const seen = new Map();
    return list.map((ref) => {
      const group = `${isOverflow(ref)}/${bandOf(ref, slot)}`;
      seen.set(group, (seen.get(group) ?? -1) + 1);
      return { ref, rank: seen.get(group), turn };
    });
  });
  const order = byBand(slot);
  return keyed.sort((a, b) => order(a.ref, b.ref) || a.rank - b.rank || a.turn - b.turn).map(({ ref }) => ref);
}

function resolveLadders(tiers) {
  const slot = (name, start) => merge(tiers.map((t) => t.ladders[name]), name, start).map(ladderEntry);
  return {
    tier1: slot('triage', 0),
    commandRunner: slot('triage', 0),
    builderA: slot('builderA', 0),
    testerA: slot('tester', 1),
    auditorA: slot('auditor', 1),
    builderB: slot('builderB', 1),
    testerB: slot('tester', 2),
    auditorB: slot('auditor', 0),
    architect: slot('planner', 0),
    // The two strongest providers' top auditors.
    dualAudit: tiers.map((t) => t.ladders.auditor[0]).sort(byBand('auditor')).slice(0, 2).map(ladderEntry),
  };
}

function resolveParent(claude, requested) {
  if (requested == null) return claude ? { ...claude.parentDefault } : null;
  if (!claude?.parentOptions.includes(requested)) {
    const options = claude?.parentOptions.join(', ') ?? 'none (needs an eligible Claude tier)';
    throw new Error(`--parent ${requested} is not available on the selected Claude tier; options: ${options}`);
  }
  return { model: requested, effort: claude.parentDefault.effort };
}

export function resolveTiers({ claude = 'none', codex = 'none', antigravity = 'none' } = {}, { parent, allowUsageCredits = false } = {}) {
  const subscriptions = { claude, codex, antigravity };
  const warnings = [];
  const planRestrictedModels = [];
  const eligible = new Map();
  for (const provider of PROVIDERS) {
    const selected = getTier(provider, subscriptions[provider]);
    if (selected.warning) warnings.push(`${provider} ${selected.id}: ${selected.warning}`);
    if (selected.usageBilled && !allowUsageCredits) {
      warnings.push(`${provider} ${selected.id}: models excluded; pass --allow-usage-credits to use them`);
      planRestrictedModels.push(...selected.models.map((m) => `${provider}:${m.model}`));
    } else if (selected.cliSupported) {
      eligible.set(provider, selected);
    }
  }
  if (eligible.size === 0) throw new Error(`no CLI-capable subscription (${warnings.join('; ')})`);

  const tiers = [...eligible.values()];
  const models = tiers.flatMap((t) => t.models.map((m) => ({ ...m })));
  const allowlist = Object.fromEntries(PROVIDERS.map(
    (provider) => [DISPLAY[provider], models.filter((m) => m.provider === provider).map((m) => m.model)],
  ));
  return {
    subscriptions,
    parent: resolveParent(eligible.get('claude'), parent),
    models,
    allowlist,
    ladders: resolveLadders(tiers),
    maxParallelBuilders: Math.min(MAX_BUILDERS, tiers.reduce((sum, t) => sum + t.maxParallelBuilders, 0)),
    planRestrictedModels,
    warnings,
  };
}

function presetFor(allowlist) {
  const active = PROVIDERS.filter((p) => allowlist[DISPLAY[p]].length > 0).join(',');
  return { 'claude,codex,antigravity': 'tri-provider', 'claude,codex': 'claude-codex', claude: 'claude-only' }[active] ?? 'custom';
}

export function toConfig(resolved, {
  preset, allowFastModes = false, allowUsageCredits = false, verifiedOrg = false, userBannedModels = [], compactionThreshold = 35,
} = {}) {
  const { subscriptions, parent, models, allowlist, planRestrictedModels, ladders, maxParallelBuilders } = structuredClone(resolved);
  const banned = [...userBannedModels];
  return {
    schemaVersion: 3,
    preset: preset ?? presetFor(allowlist),
    subscriptions,
    parent,
    allowFastModes,
    allowUsageCredits,
    verifiedOrg,
    models,
    allowlist,
    retiredModels: [...RETIRED_MODELS],
    planRestrictedModels,
    userBannedModels: banned,
    bannedModels: banned,
    ladders,
    maxParallelBuilders,
    defaultModel: allowlist.Claude.includes(PARENTS.sonnet) ? PARENTS.sonnet : ladders.builderA[0].split('@')[0],
    defaultEffort: 'medium',
    compactionThreshold,
    modelIds: {},
    discovery: {},
    telemetry: { enabled: true, maxBytes: 1048576 },
    preflight: { ttl: 43200000 },
  };
}

const versionOf = (value) => String(value?.version ?? value).split('.').map(Number);

/** Numerically newer dotted version; objects must also share a family. */
export function supersedes(a, b) {
  if (a?.family !== b?.family) return false;
  const [left, right] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}
