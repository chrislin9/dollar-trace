// Model choice: plain-language descriptions, the order "Auto" tries models in, and
// per-session memory of which models turned out to be busy or unavailable for this key.
//
// The models.list endpoint can't say which models are overloaded, which have no free-tier
// quota, or which are closed to new users, so that is learned from errors as requests are made.

export const AUTO = "auto";

/** How many models Auto tries for one request before giving up (each failure is fast). */
export const MAX_AUTO_ATTEMPTS = 3;

const COOLDOWN_MS = { busy: 60_000, rate: 60_000 };
const PERMANENT = new Set(["unavailable", "no-free-tier", "quota"]);

/** Classify a model id, e.g. "gemini-2.5-flash-lite-preview-06-17". */
export function describeModel(id) {
  const version = parseFloat((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
  const family = /flash-lite/.test(id) ? "flash-lite" : /flash/.test(id) ? "flash" : /pro/.test(id) ? "pro" : "other";
  // "-latest" aliases move to new (sometimes preview) models without notice, so they count as previews.
  const preview = /(preview|exp|latest|thinking)/i.test(id) || !version;
  return { id, version, family, preview };
}

const FAMILY_BLURB = {
  flash: "Balanced: good estimates at a reasonable speed. The best default.",
  "flash-lite": "Fastest, with the most free-tier quota. Estimates are rougher.",
  pro: "Most careful reasoning, but slow, with little or no free-tier quota.",
  other: "General-purpose model.",
};
const FAMILY_TAG = { flash: "balanced", "flash-lite": "fastest", pro: "most accurate, slow", other: "" };

/**
 * Rank models for Auto, trading off accuracy against latency and availability:
 * current stable Flash, current stable Flash-Lite, preview Flash, current stable Pro,
 * older stable generations (often closed to new keys), then everything else.
 * Newest first within each group; pinned ids like "-001" come after their alias.
 */
export function rankModels(models) {
  const described = models.map((m) => ({ ...describeModel(m.id), label: m.label || m.id }));
  const newestStable = {};
  for (const d of described) if (!d.preview) newestStable[d.family] = Math.max(newestStable[d.family] ?? 0, d.version);
  const current = (d) => !d.preview && d.version === newestStable[d.family];
  const groups = [
    (d) => d.family === "flash" && current(d),
    (d) => d.family === "flash-lite" && current(d),
    (d) => d.family === "flash" && d.preview,
    (d) => d.family === "pro" && current(d),
    (d) => !d.preview && (d.family === "flash" || d.family === "flash-lite"),
    () => true,
  ];
  const byNewest = (a, b) => b.version - a.version || a.id.length - b.id.length || a.id.localeCompare(b.id);
  const out = [];
  const seen = new Set();
  for (const inGroup of groups) {
    for (const d of described.filter((x) => !seen.has(x.id) && inGroup(x)).sort(byNewest)) {
      seen.add(d.id);
      out.push(d);
    }
  }
  return out;
}

/** The model Auto tries first (also the old single-model default). */
export function pickDefaultModel(models) {
  return rankModels(models)[0]?.id ?? null;
}

/**
 * Group models for the dropdown: the newest stable model of each family is "recommended",
 * previews are flagged as often busy, and older generations as possibly closed to new keys.
 */
export function groupModels(models) {
  const ranked = rankModels(models);
  const recommended = [];
  const preview = [];
  const older = [];
  const topOfFamily = new Set();
  for (const d of ranked) {
    if (d.preview) preview.push(d);
    else if (d.family !== "other" && !topOfFamily.has(d.family)) {
      topOfFamily.add(d.family);
      recommended.push(d);
    } else older.push(d);
  }
  return { recommended, preview, older };
}

/** Short tag for the dropdown, e.g. "balanced". */
export function modelTag(id) {
  const d = describeModel(id);
  return [FAMILY_TAG[d.family], d.preview ? "preview" : ""].filter(Boolean).join(", ");
}

/** One or two sentences explaining what picking this model means. */
export function modelBlurb(id, { older = false } = {}) {
  const d = describeModel(id);
  const parts = [FAMILY_BLURB[d.family]];
  if (d.preview) parts.push("Preview: newer, but often overloaded and can be withdrawn without notice.");
  else if (older) parts.push("Older generation: may be unavailable to new API keys.");
  return parts.join(" ");
}

/**
 * In-memory record of what went wrong with each model this session. Busy and rate-limited
 * models cool down after a while; models the key can't use stay excluded until the key changes.
 */
export class ModelHealth {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.entries = new Map(); // id -> { kind, until (ms, Infinity = this session) }
  }

  record(id, err) {
    const kind = err?.kind;
    if (PERMANENT.has(kind)) this.entries.set(id, { kind, until: Infinity });
    else if (kind in COOLDOWN_MS) this.entries.set(id, { kind, until: this.now() + (err.retryAfterMs || COOLDOWN_MS[kind]) });
  }

  recordSuccess(id) {
    this.entries.delete(id);
  }

  /** { kind, until } if the model should be avoided right now, else null. */
  status(id) {
    const e = this.entries.get(id);
    if (!e) return null;
    if (e.until <= this.now()) {
      this.entries.delete(id);
      return null;
    }
    return e;
  }

  isExcluded(id) {
    return this.status(id)?.until === Infinity;
  }
}

/** Models for Auto to try, in order: healthy ones first, then ones cooling down (soonest first). */
export function autoCandidates(models, health) {
  const ranked = rankModels(models).map((d) => d.id);
  const ready = ranked.filter((id) => !health.status(id));
  const cooling = ranked
    .filter((id) => health.status(id) && !health.isExcluded(id))
    .sort((a, b) => health.status(a).until - health.status(b).until);
  return [...ready, ...cooling];
}

// Errors that are about one model; another model may well work. Anything else (bad key,
// network failure, blocked prompt) would fail the same way everywhere, so Auto stops.
const MODEL_SPECIFIC = new Set(["busy", "rate", "quota", "no-free-tier", "unavailable"]);

const REASON = {
  busy: "is overloaded right now",
  rate: "hit its per-minute rate limit",
  quota: "has used up today's free quota",
  "no-free-tier": "isn't in the free tier for your key",
  unavailable: "isn't available to your key",
};

/** e.g. "gemini-3-flash-preview is overloaded right now" */
export const describeFailure = (id, kind) => `${id} ${REASON[kind] || "failed"}`;

/**
 * Run `call(modelId)` on each candidate in turn until one succeeds, recording failures in
 * `health`. Returns { result, model, skipped: [{ model, kind }] }. `onSwitch(skipped)` is
 * called before each retry so the UI can say what is happening.
 */
export async function runWithFallback(candidates, call, { health, auto = true, maxAttempts = auto ? MAX_AUTO_ATTEMPTS : 1, onSwitch } = {}) {
  const tries = candidates.slice(0, maxAttempts);
  if (!tries.length) {
    const e = new Error("None of the Gemini models are available to your key right now. Wait a minute, or try a new key.");
    e.kind = "unavailable";
    throw e;
  }
  const skipped = [];
  let lastErr = null;
  for (const model of tries) {
    if (skipped.length) onSwitch?.(skipped, model);
    try {
      const result = await call(model);
      health?.recordSuccess(model);
      return { result, model, skipped };
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      health?.record(model, err);
      if (!MODEL_SPECIFIC.has(err?.kind)) throw err;
      skipped.push({ model, kind: err.kind, retryAfterMs: err.retryAfterMs });
      lastErr = err;
    }
  }
  throw fallbackError(skipped, lastErr, auto);
}

function fallbackError(skipped, lastErr, auto) {
  const waitable = skipped.some((s) => s.kind === "busy" || s.kind === "rate");
  let message;
  if (!auto) {
    const s = skipped[0];
    const secs = s.retryAfterMs ? ` Try again in about ${Math.ceil(s.retryAfterMs / 1000)} s,` : waitable ? " Try again in a minute," : "";
    message = `${describeFailure(s.model, s.kind)}.${secs || " Pick another model,"} or choose Auto to switch models automatically.`;
  } else {
    message = `Tried ${skipped.length} models: ${skipped.map((s) => describeFailure(s.model, s.kind)).join("; ")}. ${
      waitable ? "Wait a minute and try again." : "Try another key."
    }`;
  }
  const e = new Error(message);
  e.kind = lastErr?.kind;
  e.skipped = skipped;
  return e;
}
