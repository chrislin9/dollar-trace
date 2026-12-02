const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * `kind` says what went wrong, so callers can decide whether another model might work:
 *  - "busy":        the model is overloaded or had a server error (high traffic); retry later
 *  - "rate":        per-minute free-tier rate limit; retry after `retryAfterMs`
 *  - "quota":       today's free-tier quota for this model is used up
 *  - "no-free-tier": this model has no free-tier quota for this key (429 with "limit: 0")
 *  - "unavailable": the key can't use this model (retired, closed to new users, no access)
 *  - "auth":        the API key itself was rejected (no model will work)
 *  - "error":       anything else (bad request, blocked prompt, malformed output, ...)
 */
export class GeminiError extends Error {
  constructor(message, status, { kind = "error", retryAfterMs = null } = {}) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

// The key travels in a request header, never in the URL, so it does not end up in
// URL-based logs, the network panel's URL column, or error messages.
function headers(apiKey) {
  return { "Content-Type": "application/json", "x-goog-api-key": apiKey };
}

const parseSeconds = (s) => {
  const m = /^(\d+(?:\.\d+)?)s$/.exec(String(s || ""));
  return m ? Math.ceil(Number(m[1]) * 1000) : null;
};

/** Map an error response to a GeminiError with a `kind` (exported for tests). */
export function errorFromResponse(status, body) {
  const err = body?.error || {};
  const detail = err.message || "";
  const details = Array.isArray(err.details) ? err.details : [];
  const typed = (suffix) => details.filter((d) => String(d?.["@type"] || "").endsWith(suffix));
  const retryAfterMs = parseSeconds(typed("RetryInfo")[0]?.retryDelay);
  const quotaIds = typed("QuotaFailure").flatMap((d) => (d.violations || []).map((v) => String(v.quotaId || "")));
  const make = (kind, message, extra = {}) => new GeminiError(message, status, { kind, ...extra });

  if (status === 400 && /api key/i.test(detail)) return make("auth", "That API key was rejected by Gemini.");
  if (status === 401) return make("auth", "That API key was rejected by Gemini.");
  if (status === 404 || /no longer available|not available to new|not supported for generateContent|is not found/i.test(detail)) {
    return make("unavailable", `This model isn't available to your key. ${detail}`.trim());
  }
  if (status === 403) {
    // A key-wide denial (API disabled, key restricted) affects every model; a model-specific one doesn't.
    return make(/model/i.test(detail) ? "unavailable" : "auth", `Access denied (403). ${detail}`.trim());
  }
  if (status === 429) {
    if (/limit:\s*0\b/.test(detail)) return make("no-free-tier", "This model isn't included in the free tier for your key.");
    if (quotaIds.some((q) => /PerDay/i.test(q)) || /per day|daily/i.test(detail)) {
      return make("quota", "Today's free-tier quota for this model is used up.");
    }
    return make("rate", "Gemini rate limit reached (free tier). Wait a minute and try again.", { retryAfterMs });
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return make("busy", `The model is overloaded right now (Gemini ${status}). Try again shortly.`, { retryAfterMs });
  }
  return make("error", `Gemini error ${status}${detail ? `: ${detail}` : ""}`);
}

async function readError(res) {
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* non-JSON error body */
  }
  return errorFromResponse(res.status, body);
}

const EXCLUDED_MODEL = /(embed|tts|image|imagen|audio|live|vision|robotics|aqa|learnlm|computer-use|veo|native)/i;

/** List models usable for text generation with this key. Also serves as a key check. */
export async function listModels(apiKey, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(`${API_BASE}/models?pageSize=1000`, { headers: headers(apiKey), signal });
  if (!res.ok) throw await readError(res);
  const body = await res.json();
  return (body.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => ({ id: String(m.name).replace(/^models\//, ""), label: m.displayName || m.name }))
    .filter((m) => m.id.startsWith("gemini") && !EXCLUDED_MODEL.test(m.id));
}

/**
 * Call generateContent with a JSON response schema and return the parsed object.
 * Pass either `prompt` (a single user turn) or `contents`, a multi-turn conversation as
 * [{ role: "user" | "model", text }, ...] ending with a user turn. The REST API is
 * stateless, so a "session" is continued by resending the earlier turns.
 */
export async function generateJson(
  apiKey,
  { model, system, prompt, contents, schema, temperature = 0.4 },
  { fetchImpl = fetch, signal } = {}
) {
  const turns = contents
    ? contents.map((t) => ({ role: t.role === "model" ? "model" : "user", parts: [{ text: String(t.text) }] }))
    : [{ role: "user", parts: [{ text: prompt }] }];
  const res = await fetchImpl(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: headers(apiKey),
    signal,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: turns,
      generationConfig: { responseMimeType: "application/json", responseSchema: schema, temperature },
    }),
  });
  if (!res.ok) throw await readError(res);
  const body = await res.json();

  if (body.promptFeedback?.blockReason) {
    throw new GeminiError(`Gemini blocked the request (${body.promptFeedback.blockReason}).`);
  }
  const cand = body.candidates?.[0];
  const text = (cand?.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  if (!text) throw new GeminiError(`Gemini returned no content${cand?.finishReason ? ` (${cand.finishReason})` : ""}.`);
  try {
    return JSON.parse(text);
  } catch {
    // Occasionally wrapped in a code fence despite responseMimeType.
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new GeminiError("Gemini returned malformed JSON.");
  }
}
