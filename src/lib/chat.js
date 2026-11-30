import { ITEM_SCHEMA, OTHER_NAME, SYSTEM_INSTRUCTION, describePurchase } from "./breakdown.js";
import { formatMoney, formatPercent } from "./money.js";
import { buildPath, levelTitle } from "./tree.js";

// Follow-up questions about a trace. The Gemini REST API is stateless, so the "session"
// is the earlier questions and answers resent with each request, plus a fresh snapshot
// of the whole tree (it may have changed since: new drill-downs, earlier revisions).

export const MAX_HISTORY_MESSAGES = 12; // earlier turns resent per request (6 Q&A pairs)
export const MAX_QUESTION_CHARS = 2000;

export const CHAT_SYSTEM_INSTRUCTION = `${SYSTEM_INSTRUCTION}

You are now answering the user's follow-up questions about a money breakdown you produced earlier. The current breakdown tree is included with each question; each level has an ID like [L0].

Answering:
- Answer the specific question directly, in plain text (no Markdown), usually under 200 words.
- Be explicit about the basis of each figure: say whether it comes from the entity's own published filings or disclosures, from industry benchmarks or averages of comparable companies (name the comparable companies or the benchmark and the metric), or from your own inference. If no entity-specific data exists (e.g. a private company), say so plainly.
- The tree's explanations are the only record of how earlier estimates were made. If you are reconstructing the reasoning, say so. Do not invent sources, URLs, quotes, or exact figures.

Revising the tree:
- Revise a level only when the discussion shows its numbers are materially wrong: a better source, an error you notice, or information from the user that you find credible. Do not revise just because the user asked a question or disagreed without new information. Most answers need no revisions; then return an empty list.
- A revision replaces a level's complete list of named destinations, under the same rules as the original breakdowns. Keep the exact names of destinations that stay, so the deeper levels stay attached. Omit "${OTHER_NAME}"; it is computed from whatever your shares leave over.
- Keep the tree consistent: revise every level the new information affects, including parent levels (e.g. if a founder's stake turns out to be different, revise the level that pays the founder and any other level that depends on it).
- In the answer, briefly say what you changed and why.`;

export function buildChatSchema(levelIds) {
  return {
    type: "OBJECT",
    properties: {
      answer: { type: "STRING", description: "Plain-text answer to the user's question." },
      revisions: {
        type: "ARRAY",
        description: "Levels whose numbers should change because of what this answer found. Usually empty.",
        items: {
          type: "OBJECT",
          properties: {
            level: { type: "STRING", enum: levelIds, description: "ID of the level to replace, e.g. L0." },
            reason: { type: "STRING", description: "One sentence: what new information justifies the change." },
            summary: { type: "STRING", description: "Updated 1-2 sentence summary for the level, if it changes." },
            items: { type: "ARRAY", description: "The level's complete new list of named destinations.", items: ITEM_SCHEMA },
          },
          required: ["level", "reason", "items"],
        },
      },
    },
    required: ["answer", "revisions"],
  };
}

/** Text snapshot of every level in the tree, with IDs the model can cite in revisions. */
export function describeTree(trace) {
  const currency = trace.root.currency;
  const levels = [...trace.levels.values()]
    .filter((l) => l.data)
    .sort((a, b) => a.names.length - b.names.length || pathOrder(a.names, b.names));
  const ids = new Map();
  levels.forEach((l, i) => ids.set(`L${i}`, l.names));
  const idOf = (names) => [...ids].find(([, n]) => n.length === names.length && n.every((x, i) => x === names[i]))?.[0];

  const blocks = levels.map((l) => {
    const path = buildPath(trace, l.names);
    const node = path.at(-1);
    const where =
      l.names.length === 0
        ? "the shopper's purchase"
        : `${formatPercent(node.share)} of [${idOf(l.names.slice(0, -1))}], via ${["Your purchase", ...l.names].join(" > ")}`;
    const items = l.data.items
      .map((it) => {
        const auto = it.name === OTHER_NAME ? " (computed remainder)" : ` [${it.confidence}]`;
        return `- ${it.name}: ${formatPercent(it.share)} = ${formatMoney(it.amount, currency)}${auto}${
          it.explanation ? ` - ${it.explanation}` : ""
        }`;
      })
      .join("\n");
    return [
      `[${idOf(l.names)}] ${levelTitle(path)} (${where})`,
      l.data.summary && `Summary: ${l.data.summary}`,
      l.data.caveat && `Caveat: ${l.data.caveat}`,
      l.lastChange && `Revised earlier in this conversation: ${l.lastChange.reason}`,
      items,
    ]
      .filter(Boolean)
      .join("\n");
  });
  return { text: blocks.join("\n\n"), ids, idOf };
}

function pathOrder(a, b) {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Build one chat request. `history` is [{ role: "user" | "model", text }] of earlier turns
 * (only the latest MAX_HISTORY_MESSAGES are sent). Returns the generateJson arguments plus
 * `ids`, which maps the level IDs in the snapshot back to tree paths.
 */
export function buildChatRequest(trace, viewNames, history, question) {
  const { text, ids, idOf } = describeTree(trace);
  const recent = history.slice(-MAX_HISTORY_MESSAGES);
  while (recent.length && recent[0].role !== "user") recent.shift(); // must start with a user turn
  const viewing = idOf(viewNames) ?? "L0";
  const turn = `<shopping_page_data>
${describePurchase(trace.root.purchase)}
</shopping_page_data>

Current breakdown tree (amounts in ${trace.root.currency}; the shopper paid ${formatMoney(trace.root.amount, trace.root.currency)}):
<breakdown_tree>
${text}
</breakdown_tree>

The user is looking at [${viewing}].
User question: ${String(question).slice(0, MAX_QUESTION_CHARS)}`;

  return {
    contents: [...recent, { role: "user", text: turn }],
    system: CHAT_SYSTEM_INSTRUCTION,
    schema: buildChatSchema([...ids.keys()]),
    ids,
  };
}

/** Tidy the model's reply; revisions pointing at unknown level IDs are dropped. */
export function normalizeChatResponse(raw, ids) {
  const answer = String(raw?.answer ?? "").trim();
  if (!answer) throw new Error("Gemini returned an empty answer.");
  const revisions = (Array.isArray(raw?.revisions) ? raw.revisions : [])
    .filter((r) => ids.has(r?.level) && Array.isArray(r.items))
    .map((r) => ({
      level: r.level,
      names: ids.get(r.level),
      reason: String(r.reason ?? "").trim().slice(0, 400) || "Updated after your question.",
      summary: String(r.summary ?? "").trim(),
      items: r.items,
    }));
  // One revision per level; if the model repeats a level, the last one wins.
  const byLevel = new Map(revisions.map((r) => [r.level, r]));
  return { answer, revisions: [...byLevel.values()] };
}

/** What gets remembered from a model turn for later requests: the answer plus a note on what changed. */
export function historyTextForReply(answer, result) {
  const notes = (result?.applied ?? []).map((a) => `${a.title}: ${a.reason}`);
  return notes.length ? `${answer}\n\n[Updated the tree: ${notes.join("; ")}]` : answer;
}
