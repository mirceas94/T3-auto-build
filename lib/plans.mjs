// Subscription catalog and ladder resolution. Pure: no fs, no child_process.
import {
  MODELS, POOLS, PROVIDERS, PROVIDER_DISPLAY, RETIRED_MODELS, deepFreeze, inferProvider, matchRetired, normalizeModel,
  normalizeName, normalizeOverrideModel,
} from '../hooks/_catalog.mjs';

export { MODELS, POOLS, PROVIDERS, RETIRED_MODELS, matchRetired };

export const PARENTS = { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', fable: 'claude-fable-5-2' };

const DISPLAY = PROVIDER_DISPLAY;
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
  // 6.3 Astra leads WebDev Arena & TB 4.1 with 3x included quota; 6.1 Sol stays Codex's top auditor (64% AA-Omniscience).
  'gpt-6.3-astra': [0, 3, 3, 3, 2, 2],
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
  // 6.3 Astra dipped on codebase Q&A (SWE-Atlas-QnA) at medium effort; keep audits at high.
  'gpt-6.3-astra': { auditor: 'high' },
  // Antigravity defaults Gemini to medium, where Neon and Hydrogen lose 5-10 index points.
  'gemini-4-neon': { builder: 'high', tester: 'high' },
  'gemini-4-hydrogen': { builder: 'high', tester: 'high' },
};

const BANDS_BY_NAME = new Map(Object.entries(BANDS).map(([id, row]) => [normalizeName(id), row]));
const EFFORT_BY_NAME = new Map(Object.entries(EFFORT).map(([id, row]) => [normalizeName(id), row]));
const LADDER_SLOT = {
  tier1: 'triage', commandRunner: 'triage', builderA: 'builderA', builderB: 'builderB', testerA: 'tester',
  testerB: 'tester', auditorA: 'auditor', auditorB: 'auditor', architect: 'planner', dualAudit: 'auditor',
};

function overrideIndex(overrides) {
  const list = Array.isArray(overrides) ? overrides : Array.isArray(overrides?.models) ? overrides.models : [];
  const byKey = new Map();
  const byName = new Map();
  for (const raw of list) {
    const key = normalizeName(raw.model.trim());
    const fullKey = `${raw.provider}:${key}`;
    const entry = normalizeOverrideModel(raw, byKey.get(fullKey) ?? null);
    byKey.set(fullKey, entry);
    byName.set(key, entry);
  }
  return { byKey, byName };
}

function parseRef(ref) {
  const bare = String(ref).split('@')[0].trim();
  const colon = bare.indexOf(':');
  return colon >= 0
    ? { provider: bare.slice(0, colon).toLowerCase(), id: bare.slice(colon + 1) }
    : { provider: null, id: bare };
}

function lookupOverride(ref, overrides) {
  if (!overrides) return null;
  const { byKey, byName } = overrideIndex(overrides);
  const { provider, id } = parseRef(ref);
  const key = normalizeName(id);
  const resolvedProvider = provider ?? MODELS[id]?.provider ?? inferProvider(id) ?? null;
  if (resolvedProvider) return byKey.get(`${resolvedProvider}:${key}`) ?? null;
  return byName.get(key) ?? null;
}

/** Capability band for a model ref in a slot (0..3, or null when excluded), consulting overrides first. */
export function bandOf(ref, slot, overrides) {
  const slotIdx = SLOTS.indexOf(slot);
  if (slotIdx < 0) return null;
  const { id } = parseRef(ref);
  const entry = lookupOverride(ref, overrides);
  if (entry?.bands && Object.hasOwn(entry.bands, slot)) return entry.bands[slot];
  const builtin = BANDS_BY_NAME.get(normalizeName(id));
  if (builtin) return builtin[slotIdx];
  if (entry) return entry.scarceQuota && slot === 'triage' ? null : 1;
  return null;
}

/** A model's capability band in a ladder (id or display name), or null when the catalog has none. */
export function ladderBand(model, ladder, overrides) {
  const slot = LADDER_SLOT[ladder];
  return slot ? bandOf(model, slot, overrides) : null;
}

const modelOf = (ref) => parseRef(ref).id;

export function effortOf(id, slot, overrides) {
  const role = slot.startsWith('builder') ? 'builder' : slot;
  const entry = lookupOverride(id, overrides);
  const ownOverride = entry?.effort ?? {};
  const ownStatic = EFFORT_BY_NAME.get(normalizeName(modelOf(id))) ?? {};
  return ownOverride[role] ?? ownOverride['*'] ?? ownStatic[role] ?? ownStatic['*'] ?? (role === 'planner' ? 'high' : null);
}

const NO_WINDOWS = { fiveHour: false, weekly: false, subCaps: {} };

/** Cross-hosted, or from a capped pool: overflow/escalation only. Takes "provider:model[@effort]" or "model[@effort]". */
export function isOverflow(ref, overrides) {
  const { provider, id } = parseRef(ref);
  const entry = lookupOverride(ref, overrides);
  if (entry) {
    if (entry.scarceQuota || entry.crossHosted || (entry.pool && entry.pool !== 'standard')) return true;
    const native = MODELS[id]?.provider ?? inferProvider(id);
    return Boolean(provider && native && native !== provider);
  }
  const builtin = MODELS[id];
  if (builtin) return (provider ? builtin.provider !== provider : false) || builtin.scarceQuota;
  const native = inferProvider(id);
  return Boolean(provider && native && native !== provider);
}

/** Capability order: standard pools first, then by band; a stable sort keeps ties in roster order. */
const byBand = (slot, overrides) => (a, b) =>
  Number(isOverflow(a, overrides)) - Number(isOverflow(b, overrides))
  || (bandOf(b, slot, overrides) ?? -1) - (bandOf(a, slot, overrides) ?? -1);

function tierLadders(provider, models, overrides) {
  return Object.fromEntries(SLOTS.map((slot) => {
    const refs = models.map((m) => `${provider}:${m.model}`).filter((ref) => bandOf(ref, slot, overrides) != null);
    return [slot, refs.sort(byBand(slot, overrides)).map((ref) => {
      const effort = effortOf(ref, slot, overrides);
      return effort ? `${ref}@${effort}` : ref;
    })];
  }));
}

export function tier(provider, id, label, {
  ids = [], cross = [], builders = 0, warning, usageBilled = false, windows, subCaps = {}, parent, parentOptions = [], overrides,
} = {}) {
  const entry = (name, extra) => {
    const found = lookupOverride(`${provider}:${name}`, overrides) ?? MODELS[name];
    const { family, version, pool, scarceQuota } = found ?? {
      family: normalizeName(name), version: '1', pool: 'standard', scarceQuota: false,
    };
    return { provider, model: name, pool, scarceQuota, family, version, ...extra };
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
    ladders: tierLadders(provider, models, overrides),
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
  // Ordered newest-first within each tier so stable sort breaks capability-band ties in favor of newer releases.
  const base = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'];
  const all = [...base, 'gpt-6.2-astra', 'gpt-6-astra'];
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
function ladderEntry(ref, overrides) {
  const [provider, rest] = ref.split(':');
  const id = rest.split('@')[0];
  const entry = lookupOverride(ref, overrides);
  if (entry?.crossHosted) return ref;
  const native = MODELS[id]?.provider ?? inferProvider(id);
  return !native || native === provider ? rest : ref;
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

function expandModelKeys(model, modelIds) {
  const key = (name) => normalizeName(normalizeModel(name));
  const keys = new Set([key(model)]);
  const pairs = Object.entries(modelIds ?? {})
    .filter(([, id]) => typeof id === 'string')
    .map(([name, id]) => [key(name), key(id)]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [left, right] of pairs) {
      if (keys.has(left) && !keys.has(right)) { keys.add(right); grew = true; }
      else if (keys.has(right) && !keys.has(left)) { keys.add(left); grew = true; }
    }
  }
  return keys;
}

function matchesBan(model, bannedModels, modelIds) {
  if (!Array.isArray(bannedModels) || !bannedModels.length) return false;
  const name = model.toLowerCase();
  const normalized = [normalizeName(model), ...expandModelKeys(model, modelIds)];
  const hasWord = (value) => /[\p{L}\p{N}]/u.test(value);
  return bannedModels
    .flatMap((entry) => String(entry).split('/'))
    .map((term) => term.trim().toLowerCase())
    .some((term) => {
      if (!term) return false;
      if (name.includes(term)) return true;
      const norm = normalizeName(term);
      if (norm && hasWord(norm) && normalized.some((k) => k.includes(norm))) return true;
      const stripped = normalizeModel(norm);
      return stripped !== norm && stripped && hasWord(stripped) && normalized.some((k) => k === stripped);
    });
}

function refIdentity(ref, models) {
  const { provider, id } = parseRef(ref);
  const key = normalizeName(id);
  const resolvedProvider = provider
    ?? MODELS[id]?.provider
    ?? inferProvider(id)
    ?? models.find((m) => normalizeName(m.model) === key)?.provider
    ?? null;
  return { provider: resolvedProvider, key };
}

/**
 * Purely merges validated catalog overrides (`models`, `retiredModels`, `aliases`) into a config object,
 * inserting override models into `models`, `allowlist`, and `ladders` by capability band and overflow status.
 */
export function applyOverrides(config, overrides) {
  if (!overrides || config?.catalogOverrides === false) return config;
  const hasModels = Array.isArray(overrides.models) && overrides.models.length > 0;
  const hasRetired = Array.isArray(overrides.retiredModels) && overrides.retiredModels.length > 0;
  const hasAliases = overrides.aliases && Object.keys(overrides.aliases).length > 0;
  if (!hasModels && !hasRetired && !hasAliases) return config;

  const next = structuredClone(config);
  if (hasRetired) {
    next.retiredModels = [...new Set([...RETIRED_MODELS, ...(next.retiredModels ?? []), ...overrides.retiredModels])];
  }
  if (hasAliases) {
    next.modelIds = { ...overrides.aliases, ...(next.modelIds ?? {}) };
  }
  if (!hasModels) return next;

  const retired = [...new Set([...RETIRED_MODELS, ...(next.retiredModels ?? [])])];
  const banned = [...new Set([...(next.bannedModels ?? []), ...(next.userBannedModels ?? [])])];
  next.models = Array.isArray(next.models) ? [...next.models] : [];
  next.allowlist = next.allowlist && typeof next.allowlist === 'object'
    ? Object.fromEntries(Object.entries(next.allowlist).map(([k, v]) => [k, [...v]]))
    : {};
  const ladders = next.ladders && typeof next.ladders === 'object'
    ? Object.fromEntries(Object.entries(next.ladders).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v]))
    : null;

  const touched = new Map();
  for (const rawEntry of overrides.models) {
    const key = normalizeName(rawEntry.model.trim());
    const existingIdx = next.models.findIndex((m) => m.provider === rawEntry.provider && normalizeName(m.model) === key);
    const entry = normalizeOverrideModel(rawEntry, existingIdx >= 0 ? next.models[existingIdx] : null);
    if (matchRetired(entry.model, retired) || matchesBan(entry.model, banned, next.modelIds)) continue;
    if (existingIdx >= 0) next.models[existingIdx] = { ...next.models[existingIdx], ...entry };
    else next.models.push(entry);

    const displayKey = Object.keys(next.allowlist).find((group) => group.toLowerCase().startsWith(entry.provider))
      ?? DISPLAY[entry.provider];
    next.allowlist[displayKey] ??= [];
    if (!next.allowlist[displayKey].some((name) => normalizeName(name) === key)) next.allowlist[displayKey].push(entry.model);
    touched.set(`${entry.provider}:${key}`, entry);
  }

  // Pass merged next.models into ladder helpers so inherited pool/scarceQuota/crossHosted/bands/effort are preserved.
  const mergedCatalog = { models: next.models };
  for (const entry of touched.values()) {
    if (!ladders) break;
    const key = normalizeName(entry.model);
    const providerRef = `${entry.provider}:${entry.model}`;
    const entryOverflow = Number(isOverflow(providerRef, mergedCatalog));
    for (const [ladderName, slot] of Object.entries(LADDER_SLOT)) {
      if (!Array.isArray(ladders[ladderName])) continue;
      const band = bandOf(providerRef, slot, mergedCatalog);
      const effort = band == null ? null : effortOf(providerRef, slot, mergedCatalog);
      const displayRef = band == null ? null : ladderEntry(effort ? `${providerRef}@${effort}` : providerRef, mergedCatalog);
      if (ladderName === 'dualAudit') {
        const list = ladders.dualAudit.filter((existing) => {
          const id = refIdentity(existing, next.models);
          return !(id.provider === entry.provider && id.key === key);
        });
        const rank = (ref) => {
          const id = refIdentity(ref, next.models);
          const q = id.provider ? `${id.provider}:${parseRef(ref).id}` : ref;
          return { overflow: Number(isOverflow(q, mergedCatalog)), band: bandOf(q, 'auditor', mergedCatalog) ?? -1 };
        };
        const beats = (cand, cur) => cand.overflow < cur.overflow || (cand.overflow === cur.overflow && cand.band > cur.band);
        if (band != null) {
          const candRank = { overflow: entryOverflow, band };
          const sameIdx = list.findIndex((existing) => refIdentity(existing, next.models).provider === entry.provider);
          if (sameIdx >= 0) {
            if (beats(candRank, rank(list[sameIdx]))) list[sameIdx] = displayRef;
          } else if (list.length < 2) {
            list.push(displayRef);
          } else {
            let weakestIdx = 0;
            for (let i = 1; i < list.length; i += 1) {
              if (beats(rank(list[weakestIdx]), rank(list[i]))) weakestIdx = i;
            }
            if (beats(candRank, rank(list[weakestIdx]))) list[weakestIdx] = displayRef;
          }
        }
        list.sort((a, b) => {
          const ra = rank(a);
          const rb = rank(b);
          return ra.overflow - rb.overflow || rb.band - ra.band;
        });
        ladders.dualAudit = list;
        continue;
      }
      // Remove any existing entry for this provider+model so null bands exclude it and updated bands/effort re-sort it.
      const list = ladders[ladderName].filter((existing) => {
        const id = refIdentity(existing, next.models);
        return !(id.provider === entry.provider && id.key === key);
      });
      if (band != null) {
        const insertAt = list.findIndex((existing) => {
          const id = refIdentity(existing, next.models);
          const q = id.provider ? `${id.provider}:${parseRef(existing).id}` : existing;
          const exOverflow = Number(isOverflow(q, mergedCatalog));
          const exBand = bandOf(q, slot, mergedCatalog) ?? -1;
          return entryOverflow < exOverflow || (entryOverflow === exOverflow && band > exBand);
        });
        if (insertAt < 0) list.push(displayRef);
        else list.splice(insertAt, 0, displayRef);
      }
      ladders[ladderName] = list;
    }
  }
  // If overriding an auditor to null left dualAudit with fewer than 2 entries, backfill cross-provider from auditorA.
  if (ladders && Array.isArray(ladders.dualAudit) && Array.isArray(ladders.auditorA) && ladders.dualAudit.length < 2) {
    const seenProviders = new Set(ladders.dualAudit.map((ref) => refIdentity(ref, next.models).provider).filter(Boolean));
    for (const candidate of ladders.auditorA) {
      if (ladders.dualAudit.length >= 2) break;
      const prov = refIdentity(candidate, next.models).provider;
      if (prov && seenProviders.has(prov)) continue;
      if (!ladders.dualAudit.includes(candidate)) {
        ladders.dualAudit.push(candidate);
        if (prov) seenProviders.add(prov);
      }
    }
  }
  if (ladders) next.ladders = ladders;
  return next;
}

export function toConfig(resolved, {
  preset, allowFastModes = false, allowUsageCredits = false, verifiedOrg = false, userBannedModels = [], compactionThreshold = 35,
  overrides,
} = {}) {
  const { subscriptions, parent, models, allowlist, planRestrictedModels, ladders, maxParallelBuilders } = structuredClone(resolved);
  const banned = [...userBannedModels];
  const base = {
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
  return overrides ? applyOverrides(base, overrides) : base;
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
