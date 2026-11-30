import { test } from "node:test";
import assert from "node:assert/strict";
import { OTHER_NAME, entityKey } from "../src/lib/breakdown.js";
import {
  applyRevisions,
  buildPath,
  createTrace,
  levelTitle,
  pathKey,
  setLevel,
  snapshotLevels,
  validPrefix,
} from "../src/lib/tree.js";
import {
  MAX_HISTORY_MESSAGES,
  buildChatRequest,
  buildChatSchema,
  describeTree,
  historyTextForReply,
  normalizeChatResponse,
} from "../src/lib/chat.js";
import { generateJson } from "../src/lib/gemini.js";

const it = (name, share, extra = {}) => ({ name, share, explanation: `${name} basis`, confidence: "medium", ...extra });
const close = (a, b) => Math.abs(a - b) < 1e-9;
const item = (trace, names, name) => trace.levels.get(pathKey(names)).data.items.find((i) => i.name === name);

/** $68 Skims purchase, drilled two levels deep: opex -> employees. */
function skimsTrace() {
  const trace = createTrace({ amount: 68, currency: "USD", purchase: { title: "Skims bodysuit", siteName: "Skims" } });
  setLevel(trace, [], {
    summary: "DTC brand.",
    items: [it("Skims operating costs", 45), it("Contract manufacturers", 30), it("Kim Kardashian (co-founder)", 4.4), it("Payment processors", 3)],
  });
  setLevel(trace, ["Skims operating costs"], {
    summary: "Opex.",
    items: [it("Skims employees", 40), it("Marketing agencies", 35), it("Warehouse vendors", 20)],
  });
  setLevel(trace, ["Skims operating costs", "Skims employees"], {
    summary: "Households.",
    items: [it("Housing", 35), it("Taxes", 25)],
  });
  return trace;
}

test("tree derives amounts down the path", () => {
  const trace = skimsTrace();
  assert.ok(close(item(trace, [], "Skims operating costs").amount, 30.6));
  assert.ok(close(item(trace, ["Skims operating costs"], "Skims employees").amount, 12.24));
  assert.ok(close(item(trace, ["Skims operating costs", "Skims employees"], "Housing").amount, 4.284));
  const path = buildPath(trace, ["Skims operating costs", "Skims employees"]);
  assert.equal(path.length, 3);
  assert.deepEqual(path[1].siblings.map((s) => s.name), ["Contract manufacturers", "Kim Kardashian (co-founder)", "Payment processors"]);
  assert.equal(levelTitle(path), "Where the $12.24 to Skims employees goes");
  assert.equal(buildPath(trace, ["Nope"]), null);
  assert.deepEqual(validPrefix(trace, ["Skims operating costs", "Nope", "x"]), ["Skims operating costs"]);
});

test("setLevel rejects unusable answers and applies the once-per-path guard", () => {
  const trace = skimsTrace();
  assert.throws(() => setLevel(trace, ["Contract manufacturers"], { items: [] }));
  assert.ok(!trace.levels.has(pathKey(["Contract manufacturers"])));
  setLevel(trace, ["Contract manufacturers"], { items: [it("Factory workers", 50), it("Kim Kardashian", 10)] });
  const names = trace.levels.get(pathKey(["Contract manufacturers"])).data.items.map((i) => i.name);
  assert.ok(!names.includes("Kim Kardashian"));
});

test("revising a parent share recalculates every deeper level", () => {
  const trace = skimsTrace();
  const result = applyRevisions(
    trace,
    [
      {
        names: [],
        reason: "Skims reported higher marketing spend.",
        items: [it("Skims operating costs", 50), it("Contract manufacturers", 28), it("Kim Kardashian (co-founder)", 3), it("Payment processors", 3)],
      },
    ],
    ["Skims operating costs", "Skims employees"]
  );
  assert.equal(result.applied.length, 1);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.recalculated, 2, "both drilled levels below get new amounts");
  assert.ok(close(item(trace, ["Skims operating costs"], "Skims employees").amount, 13.6));
  assert.ok(close(item(trace, ["Skims operating costs", "Skims employees"], "Housing").amount, 4.76));
  assert.deepEqual(result.viewNames, ["Skims operating costs", "Skims employees"]);

  const a = result.applied[0];
  assert.equal(a.title, "Where your $68.00 goes");
  assert.deepEqual(a.changed.map((c) => [c.name, c.from, c.to]), [
    ["Skims operating costs", 45, 50],
    ["Contract manufacturers", 30, 28],
    ["Kim Kardashian (co-founder)", 4.4, 3],
  ]);
  // The chart marks what changed.
  assert.equal(item(trace, [], "Skims operating costs").prevShare, 45);
  assert.equal(item(trace, [], "Payment processors").prevShare, undefined);
  assert.equal(trace.levels.get(pathKey([])).lastChange.reason, "Skims reported higher marketing spend.");
  assert.equal(trace.levels.get(pathKey([])).data.summary, "DTC brand.", "summary kept when not revised");
});

test("renamed bars keep their deeper levels; removed bars drop them", () => {
  const trace = skimsTrace();
  const renamed = applyRevisions(
    trace,
    [
      {
        names: [],
        reason: "Clarify.",
        items: [it("Skims operating costs (SG&A)", 45), it("Contract manufacturers", 30), it("Kim Kardashian (founder, ~30% stake)", 4.4), it("Payment processors", 3)],
      },
    ],
    ["Skims operating costs", "Skims employees"]
  );
  assert.deepEqual(renamed.viewNames, ["Skims operating costs (SG&A)", "Skims employees"]);
  assert.ok(trace.levels.has(pathKey(["Skims operating costs (SG&A)", "Skims employees"])));
  assert.equal(renamed.droppedLevels, 0);
  assert.deepEqual(renamed.applied[0].renamed.map((r) => r.to), ["Skims operating costs (SG&A)", "Kim Kardashian (founder, ~30% stake)"]);
  assert.deepEqual(renamed.applied[0].changed, []);
  assert.equal(item(trace, [], "Kim Kardashian (founder, ~30% stake)").isNew, undefined, "a rename is not 'new'");

  const removed = applyRevisions(
    trace,
    [{ names: [], reason: "Restructure.", items: [it("Skims employees", 30), it("Contract manufacturers", 40), it("Payment processors", 3)] }],
    renamed.viewNames
  );
  assert.equal(removed.droppedLevels, 2);
  assert.deepEqual(removed.viewNames, []);
  assert.deepEqual(removed.applied[0].removed.sort(), ["Kim Kardashian (founder, ~30% stake)", "Skims operating costs (SG&A)"]);
  assert.deepEqual(removed.applied[0].added.map((a) => a.name), ["Skims employees"]);
  assert.equal(item(trace, [], "Skims employees").isNew, true);
});

test("parent and child revisions in one reply stay consistent", () => {
  const trace = skimsTrace();
  const result = applyRevisions(
    trace,
    [
      // Child listed first on purpose: parents are applied first, then the child follows the rename.
      { names: ["Skims operating costs"], reason: "Child.", items: [it("Skims employees", 50), it("Marketing agencies", 30)] },
      { names: [], reason: "Parent.", items: [it("Skims operating costs (SG&A)", 45), it("Kim Kardashian", 5)] },
    ],
    []
  );
  assert.deepEqual(result.skipped, []);
  assert.equal(result.applied.length, 2);
  assert.deepEqual(result.applied.map((a) => a.names), [[], ["Skims operating costs (SG&A)"]]);
  assert.equal(item(trace, ["Skims operating costs (SG&A)"], "Skims employees").share, 50);
  assert.equal(item(trace, ["Skims operating costs (SG&A)"], "Skims employees").prevShare, 40);
  assert.ok(trace.levels.has(pathKey(["Skims operating costs (SG&A)", "Skims employees"])), "grandchild followed too");
  assert.equal(result.droppedLevels, 0);
  assert.equal(result.recalculated, 1, "grandchild amount follows the child's new share");
});

test("a revision that adds an already-listed recipient folds it out of deeper levels", () => {
  const trace = skimsTrace();
  setLevel(trace, ["Contract manufacturers"], { items: [it("Factory workers", 50), it("Shenzhen Logistics Co", 20)] });
  applyRevisions(
    trace,
    [{ names: [], reason: "Logistics paid directly.", items: [it("Skims operating costs", 45), it("Contract manufacturers", 25), it("Shenzhen Logistics", 5)] }],
    []
  );
  const deeper = trace.levels.get(pathKey(["Contract manufacturers"])).data.items;
  assert.ok(!deeper.some((i) => entityKey(i.name) === "shenzhen logistics"));
  assert.match(deeper.at(-1).explanation, /already counted/);
});

test("bad revisions are skipped, not applied", () => {
  const trace = skimsTrace();
  const before = snapshotLevels(trace);
  const result = applyRevisions(
    trace,
    [
      { names: ["Gone"], reason: "x", items: [it("A", 10)] },
      { names: [], reason: "y", items: [{ name: "", share: 5 }] },
    ],
    []
  );
  assert.equal(result.applied.length, 0);
  // Shallower levels are processed first.
  assert.deepEqual(result.skipped.map((s) => s.why), ["Model returned no usable destinations.", "That level no longer exists."]);
  assert.deepEqual([...trace.levels.keys()], [...before.keys()]);
});

test("snapshotLevels supports undo", () => {
  const trace = skimsTrace();
  const before = snapshotLevels(trace);
  applyRevisions(trace, [{ names: [], reason: "r", items: [it("Contract manufacturers", 90)] }], []);
  assert.equal(trace.levels.size, 1);
  trace.levels = before;
  assert.equal(trace.levels.size, 3);
  assert.ok(close(item(trace, ["Skims operating costs"], "Skims employees").amount, 12.24));
});

// ------------------------------------------------------------------ chat

test("describeTree gives every level an ID and its basis", () => {
  const trace = skimsTrace();
  const { text, ids } = describeTree(trace);
  assert.deepEqual([...ids.keys()], ["L0", "L1", "L2"]);
  assert.deepEqual(ids.get("L2"), ["Skims operating costs", "Skims employees"]);
  assert.match(text, /\[L0\] Where your \$68\.00 goes \(the shopper's purchase\)/);
  assert.match(text, /\[L1\] Where the \$30\.60 to Skims operating costs goes \(45% of \[L0\]/);
  assert.match(text, /- Skims employees: 40% = \$12\.24 \[medium\] - Skims employees basis/);
  assert.match(text, new RegExp(`- ${OTHER_NAME}: .*\\(computed remainder\\)`));
});

test("buildChatRequest continues the conversation with a fresh tree snapshot", () => {
  const trace = skimsTrace();
  const history = Array.from({ length: MAX_HISTORY_MESSAGES + 3 }, (_, i) => ({ role: i % 2 ? "model" : "user", text: `t${i}` }));
  const req = buildChatRequest(trace, ["Skims operating costs"], history, "How do we know opex is 45%?");
  assert.equal(req.contents[0].role, "user", "history is trimmed to start on a user turn");
  assert.ok(req.contents.length <= MAX_HISTORY_MESSAGES + 1);
  assert.equal(req.contents.at(-2).text, `t${MAX_HISTORY_MESSAGES + 2}`);
  const last = req.contents.at(-1);
  assert.equal(last.role, "user");
  assert.match(last.text, /<shopping_page_data>[\s\S]*Skims bodysuit[\s\S]*<\/shopping_page_data>/);
  assert.match(last.text, /<breakdown_tree>[\s\S]*\[L2\][\s\S]*<\/breakdown_tree>/);
  assert.match(last.text, /The user is looking at \[L1\]/);
  assert.match(last.text, /User question: How do we know opex is 45%\?$/);
  assert.match(req.system, /industry benchmarks or averages of comparable companies/);
  assert.deepEqual(req.schema.properties.revisions.items.properties.level.enum, ["L0", "L1", "L2"]);
  assert.deepEqual(buildChatSchema(["L0"]).required, ["answer", "revisions"]);
});

test("normalizeChatResponse maps level IDs and drops junk", () => {
  const ids = new Map([["L0", []], ["L1", ["A"]]]);
  const out = normalizeChatResponse(
    {
      answer: "  Based on peers. ",
      revisions: [
        { level: "L9", reason: "x", items: [] },
        { level: "L1", reason: "first", items: [it("B", 10)] },
        { level: "L1", reason: "second", items: [it("C", 10)] },
        { level: "L0", items: "nope" },
      ],
    },
    ids
  );
  assert.equal(out.answer, "Based on peers.");
  assert.deepEqual(out.revisions.map((r) => [r.level, r.names, r.reason]), [["L1", ["A"], "second"]]);
  assert.throws(() => normalizeChatResponse({ answer: " ", revisions: [] }, ids));
  assert.deepEqual(normalizeChatResponse({ answer: "ok" }, ids).revisions, []);
});

test("historyTextForReply records applied updates for later turns", () => {
  assert.equal(historyTextForReply("A", null), "A");
  assert.equal(
    historyTextForReply("A", { applied: [{ title: "Where your $68.00 goes", reason: "New 10-K." }] }),
    "A\n\n[Updated the tree: Where your $68.00 goes: New 10-K.]"
  );
});

test("generateJson sends a multi-turn conversation", async () => {
  let body;
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"answer":"hi","revisions":[]}' }] } }] }) };
  };
  const out = await generateJson(
    "k",
    { model: "m", system: "s", schema: {}, contents: [{ role: "user", text: "q1" }, { role: "model", text: "a1" }, { role: "user", text: "q2" }] },
    { fetchImpl }
  );
  assert.equal(out.answer, "hi");
  assert.deepEqual(body.contents, [
    { role: "user", parts: [{ text: "q1" }] },
    { role: "model", parts: [{ text: "a1" }] },
    { role: "user", parts: [{ text: "q2" }] },
  ]);
});
