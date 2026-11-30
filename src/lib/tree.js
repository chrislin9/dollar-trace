import { OTHER_NAME, accountedDestinations, cleanName, entityKey, normalizeBreakdown } from "./breakdown.js";
import { formatMoney } from "./money.js";

// The money tree for one trace. Each level stores the model's raw answer; chart items,
// dollar amounts and the "count each recipient once" guard are derived from it by
// `materialize`. Because amounts are never stored, a revision anywhere (including
// one made from the chat) automatically flows down to every deeper level.
//
//   trace.levels: Map<pathKey(names), { id, names, raw, data?, lastChange? }>
//   (`id` is stable across renames, so revisions can report what moved or disappeared)
//   names = [] for the root level, ["Amazon"] for the level below the "Amazon" bar, ...

const SHARE_EPSILON = 0.05; // percentage points; smaller differences are rounding noise

export const pathKey = (names) => JSON.stringify(names);

const isPrefix = (prefix, names) => prefix.length <= names.length && prefix.every((n, i) => names[i] === n);

export function createTrace({ amount, currency, purchase }) {
  return { root: { name: "Your purchase", amount, currency, purchase }, levels: new Map(), nextId: 1 };
}

/** Store the model's answer for the level at `names` (throws if it has no usable items). */
export function setLevel(trace, names, raw) {
  normalizeBreakdown(raw, 1); // validate before it can enter the tree
  const key = pathKey(names);
  const prev = trace.levels.get(key);
  trace.levels.set(key, { id: prev?.id ?? trace.nextId++, ...prev, names: [...names], raw });
  materialize(trace);
}

/**
 * The prompt path for `names`: [root, ...drilled nodes] with current amounts and the
 * siblings shown next to each node. Returns null if a step no longer exists (or its
 * parent level hasn't been materialized).
 */
export function buildPath(trace, names) {
  const path = [trace.root];
  for (let i = 0; i < names.length; i++) {
    const items = trace.levels.get(pathKey(names.slice(0, i)))?.data?.items;
    const item = items?.find((it) => it.name === names[i] && it.drillable);
    if (!item) return null;
    path.push({
      name: item.name,
      amount: item.amount,
      share: item.share,
      explanation: item.explanation,
      siblings: items.filter((it) => it !== item && it.drillable).map(({ name, amount, share }) => ({ name, amount, share })),
    });
  }
  return path;
}

/** Longest prefix of `names` that still leads to an existing bar. */
export function validPrefix(trace, names) {
  let n = names.length;
  while (n > 0 && !buildPath(trace, names.slice(0, n))) n--;
  return names.slice(0, n);
}

/**
 * Recompute every level's chart items from its raw answer, top-down: amounts come from
 * the parent bar, already-counted recipients are folded into "Other", and levels whose
 * bar no longer exists are dropped.
 */
export function materialize(trace) {
  const ordered = [...trace.levels.values()].sort((a, b) => a.names.length - b.names.length);
  for (const level of ordered) {
    const path = buildPath(trace, level.names);
    if (!path) {
      trace.levels.delete(pathKey(level.names));
      continue;
    }
    const data = normalizeBreakdown(level.raw, path.at(-1).amount, { exclude: accountedDestinations(path) });
    const prev = level.lastChange?.prevShares;
    if (prev) {
      data.items = data.items.map((it) => {
        if (it.name === OTHER_NAME) return it;
        if (!(it.name in prev)) return { ...it, isNew: true };
        return Math.abs(prev[it.name] - it.share) >= SHARE_EPSILON ? { ...it, prevShare: prev[it.name] } : it;
      });
    }
    level.data = data;
  }
}

export function levelTitle(path) {
  const root = path[0];
  const node = path.at(-1);
  return path.length === 1
    ? `Where your ${formatMoney(root.amount, root.currency)} goes`
    : `Where the ${formatMoney(node.amount, root.currency)} to ${node.name} goes`;
}

/** Deep copy of the levels, for undo. */
export const snapshotLevels = (trace) => structuredClone(trace.levels);

/**
 * Match each item at a level to what it's called in `newItems`: the same name, or the single
 * new item naming the same recipient ("Kim Kardashian (co-founder)" -> "Kim Kardashian
 * (founder, ~30% stake)"). Renamed bars keep their deeper levels; items with no match are
 * treated as removed, and materialize drops their deeper levels.
 */
function renamesFor(oldItems, newItems) {
  const newNames = newItems.map((it) => cleanName(it?.name)).filter(Boolean);
  const renames = new Map();
  for (const { name } of oldItems) {
    if (name === OTHER_NAME || newNames.includes(name)) continue;
    const same = newNames.filter((n) => entityKey(n) === entityKey(name));
    if (same.length === 1) renames.set(name, same[0]);
  }
  return renames;
}

function renameSubtrees(trace, names, renames) {
  if (!renames.size) return;
  const moved = new Map();
  for (const [key, level] of trace.levels) {
    const old = level.names[names.length];
    if (level.names.length > names.length && isPrefix(names, level.names) && renames.has(old)) {
      const next = [...level.names];
      next[names.length] = renames.get(old);
      moved.set(pathKey(next), { ...level, names: next });
    } else {
      moved.set(key, level);
    }
  }
  trace.levels = moved;
}

const remap = (viewNames, names, renames) =>
  viewNames.length > names.length && isPrefix(names, viewNames) && renames.has(viewNames[names.length])
    ? viewNames.map((n, i) => (i === names.length ? renames.get(n) : n))
    : viewNames;

/**
 * Apply revisions proposed in the chat. Each revision is
 * { names, reason, summary?, caveat?, items } and replaces that level's named destinations.
 * Returns { applied, skipped, recalculated, droppedLevels, viewNames }, where `applied`
 * lists what changed per level and `viewNames` is the viewed path after renames/pruning.
 */
export function applyRevisions(trace, revisions, viewNames) {
  const amountOf = (level) => buildPath(trace, level.names)?.at(-1).amount;
  const before = new Map([...trace.levels.values()].map((l) => [l.id, amountOf(l)]));
  const applied = [];
  const skipped = [];
  let view = [...viewNames];
  // Parents first, so a child revision lands under its parent's (possibly renamed) bar.
  const pending = [...revisions].sort((a, b) => a.names.length - b.names.length).map((r) => ({ ...r }));

  for (const [i, rev] of pending.entries()) {
    const key = pathKey(rev.names);
    const level = trace.levels.get(key);
    if (!level) {
      skipped.push({ ...rev, why: "That level no longer exists." });
      continue;
    }
    const raw = { summary: rev.summary || level.raw.summary, caveat: rev.caveat || level.raw.caveat, items: rev.items };
    try {
      normalizeBreakdown(raw, 1);
    } catch (err) {
      skipped.push({ ...rev, why: err.message });
      continue;
    }
    const oldItems = level.data?.items ?? [];
    const renames = renamesFor(oldItems, rev.items);
    const prevShares = {};
    for (const it of oldItems) prevShares[renames.get(it.name) ?? it.name] = it.share;
    renameSubtrees(trace, rev.names, renames);
    view = remap(view, rev.names, renames);
    for (const later of pending.slice(i + 1)) later.names = remap(later.names, rev.names, renames);
    trace.levels.set(key, { ...trace.levels.get(key), raw, lastChange: { reason: rev.reason, prevShares } });
    applied.push({ id: level.id, reason: rev.reason, renames, oldItems });
    materialize(trace);
  }

  const byId = new Map([...trace.levels.values()].map((l) => [l.id, l]));
  const appliedIds = new Set(applied.map((a) => a.id));
  let recalculated = 0;
  for (const level of byId.values()) {
    const old = before.get(level.id);
    if (old !== undefined && !appliedIds.has(level.id) && Math.abs(old - amountOf(level)) > 1e-9) recalculated++;
  }
  const droppedLevels = [...before.keys()].filter((id) => !byId.has(id)).length;

  return {
    // A level revised and then dropped by a later parent revision in the same reply isn't reported.
    applied: applied
      .filter((a) => byId.has(a.id))
      .map((a) => {
        const { names } = byId.get(a.id);
        return { names, reason: a.reason, title: levelTitle(buildPath(trace, names)), ...diffItems(names, a, trace) };
      }),
    skipped,
    recalculated,
    droppedLevels,
    viewNames: validPrefix(trace, view),
  };
}

function diffItems(names, { renames, oldItems }, trace) {
  const newItems = trace.levels.get(pathKey(names)).data.items.filter((it) => it.name !== OTHER_NAME);
  const old = new Map(oldItems.filter((it) => it.name !== OTHER_NAME).map((it) => [renames.get(it.name) ?? it.name, it]));
  const changed = [];
  const added = [];
  for (const it of newItems) {
    const was = old.get(it.name);
    if (!was) added.push({ name: it.name, share: it.share });
    else if (Math.abs(was.share - it.share) >= SHARE_EPSILON) changed.push({ name: it.name, from: was.share, to: it.share });
    old.delete(it.name);
  }
  const removed = [...old.keys()];
  const renamed = [...renames].map(([from, to]) => ({ from, to }));
  return { changed, added, removed, renamed };
}
