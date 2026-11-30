const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export class GeminiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
  }
}

// The key travels in a request header, never in the URL, so it does not end up in
// URL-based logs, the network panel's URL column, or error messages.
function headers(apiKey) {
  return { "Content-Type": "application/json", "x-goog-api-key": apiKey };
}

async function readError(res) {
  let detail = "";
  try {
    const body = await res.json();
    detail = body?.error?.message || "";
  } catch {
    /* non-JSON error body */
  }
  if (res.status === 400 && /api key/i.test(detail)) return new GeminiError("That API key was rejected by Gemini.", 400);
  if (res.status === 403) return new GeminiError(`Access denied (403). ${detail}`.trim(), 403);
  if (res.status === 429) {
    return new GeminiError("Gemini rate limit reached (free tier). Wait a minute and try again.", 429);
  }
  return new GeminiError(`Gemini error ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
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
 * Choose a sensible default: the newest stable "flash" model (fast and on the free
 * tier), then fall back to previews, then to anything.
 */
export function pickDefaultModel(models) {
  if (!models.length) return null;
  const version = (id) => parseFloat((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
  const unstable = (id) => /(preview|exp|latest|-\d{3,}$|thinking)/i.test(id);
  const byNewest = (a, b) => version(b.id) - version(a.id) || a.id.length - b.id.length;
  const tiers = [
    (m) => /flash/.test(m.id) && !/lite/.test(m.id) && !unstable(m.id),
    (m) => /flash/.test(m.id) && !unstable(m.id),
    (m) => /flash/.test(m.id),
    () => true,
  ];
  for (const tier of tiers) {
    const hits = models.filter(tier).sort(byNewest);
    if (hits.length) return hits[0].id;
  }
  return models[0].id;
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
