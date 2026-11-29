import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney, formatPercent, guessCurrency, parsePrice } from "../src/lib/money.js";
import { MAX_ITEMS, OTHER_NAME, buildPrompt, normalizeBreakdown } from "../src/lib/breakdown.js";
import { generateJson, listModels, pickDefaultModel } from "../src/lib/gemini.js";

test("parsePrice handles common formats", () => {
  assert.equal(parsePrice("$1,299.99"), 1299.99);
  assert.equal(parsePrice("1.299,99 €"), 1299.99);
  assert.equal(parsePrice("£12,50"), 12.5);
  assert.equal(parsePrice("$24.99"), 24.99);
  assert.equal(parsePrice("1.299"), 1299);
  assert.equal(parsePrice("USD 45"), 45);
  assert.equal(parsePrice("12 345,67 €"), 12345.67);
  assert.equal(parsePrice("Currently unavailable"), null);
  assert.equal(parsePrice(""), null);
  assert.equal(parsePrice(19.5), 19.5);
});

test("guessCurrency", () => {
  assert.equal(guessCurrency("€10", ""), "EUR");
  assert.equal(guessCurrency("$10", "cad"), "CAD");
  assert.equal(guessCurrency("$10"), "USD");
});

test("formatMoney keeps tiny amounts readable", () => {
  assert.match(formatMoney(49.99, "USD"), /49\.99/);
  assert.match(formatMoney(0.0031, "USD"), /0\.0031/);
  assert.match(formatMoney(0.42, "USD"), /0\.42/);
  assert.match(formatMoney(5, "NOTACURRENCY"), /5\.00/); // falls back instead of throwing
  assert.equal(formatPercent(0.05), "<0.1%");
  assert.equal(formatPercent(4.25), "4.3%");
  assert.equal(formatPercent(42.4), "42%");
});

test("normalizeBreakdown computes amounts and fills remainder", () => {
  const out = normalizeBreakdown(
    {
      summary: "s",
      items: [
        { name: "Seller", share: 60, explanation: "a", confidence: "medium" },
        { name: "Amazon", share: 30, explanation: "b", confidence: "high" },
      ],
    },
    50
  );
  assert.deepEqual(out.items.map((i) => i.name), ["Seller", "Amazon", OTHER_NAME]);
  assert.equal(out.items[0].amount, 30);
  assert.equal(out.items[1].amount, 15);
  assert.equal(out.items[2].share, 10);
  assert.equal(out.items[2].drillable, false);
  assert.equal(out.items[0].drillable, true);
});

test("normalizeBreakdown rescales overshoot and drops junk", () => {
  const out = normalizeBreakdown(
    {
      items: [
        { name: "A", share: 80, confidence: "x" },
        { name: "B", share: 70 },
        { name: "", share: 10 },
        { name: "C", share: -5 },
        { name: "D", share: "abc" },
      ],
    },
    100
  );
  assert.equal(out.items.length, 2);
  const sum = out.items.reduce((s, i) => s + i.share, 0);
  assert.ok(Math.abs(sum - 100) < 1e-9);
  assert.equal(out.items[0].confidence, "low");
});

test("normalizeBreakdown caps item count and merges model 'Other'", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ name: `X${i}`, share: 10 }));
  items.push({ name: "Other costs", share: 0 });
  const out = normalizeBreakdown({ items }, 10);
  assert.equal(out.items.length, MAX_ITEMS + 1);
  assert.equal(out.items.at(-1).name, OTHER_NAME);
  assert.ok(Math.abs(out.items.at(-1).share - (100 - MAX_ITEMS * 10)) < 1e-9);

  // Small named recipients survive alongside a large unattributed remainder.
  const seven = Array.from({ length: 6 }, (_, i) => ({ name: `Y${i}`, share: 12 }));
  seven.push({ name: "Jeff Bezos", share: 0.8 });
  const out7 = normalizeBreakdown({ items: seven }, 10);
  assert.ok(out7.items.some((i) => i.name === "Jeff Bezos" && i.drillable));
  assert.equal(out7.items.at(-1).name, OTHER_NAME);
});

test("normalizeBreakdown rejects empty responses", () => {
  assert.throws(() => normalizeBreakdown({}, 10));
  assert.throws(() => normalizeBreakdown({ items: [] }, 10));
});

test("buildPrompt describes root and drill-down chain", () => {
  const root = {
    name: "Your purchase",
    amount: 40,
    currency: "USD",
    purchase: { title: "Earbuds", siteName: "Amazon.com", seller: "Acme LLC", url: "https://www.amazon.com/dp/X" },
  };
  const p1 = buildPrompt([root]);
  assert.match(p1, /FIRST-LEVEL/);
  assert.match(p1, /Sold by: Acme LLC/);
  assert.match(p1, /<shopping_page_data>/);

  const p2 = buildPrompt([
    root,
    { name: "Amazon", amount: 12, share: 30, explanation: "fees" },
    { name: "Jeff Bezos", amount: 0.12, share: 1 },
  ]);
  assert.match(p2, /2\. -> Amazon: \$12\.00 \(30% of step 1\)/);
  assert.match(p2, /reached "Jeff Bezos"/);
});

test("pickDefaultModel prefers newest stable flash", () => {
  const models = ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro", "gemini-3.0-flash-preview"].map(
    (id) => ({ id })
  );
  assert.equal(pickDefaultModel(models), "gemini-2.5-flash");
  assert.equal(pickDefaultModel([{ id: "gemini-3-flash-preview" }, { id: "gemini-2.5-pro" }]), "gemini-3-flash-preview");
  assert.equal(pickDefaultModel([]), null);
});

const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });

test("gemini client sends key in header, not URL, and parses output", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return jsonRes(200, {
      candidates: [{ content: { parts: [{ thought: true, text: "thinking..." }, { text: '{"summary":"ok","items":[]}' }] } }],
    });
  };
  const out = await generateJson("SECRET", { model: "gemini-2.5-flash", system: "s", prompt: "p", schema: {} }, { fetchImpl });
  assert.equal(out.summary, "ok");
  assert.ok(!calls[0].url.includes("SECRET"));
  assert.equal(calls[0].init.headers["x-goog-api-key"], "SECRET");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.responseMimeType, "application/json");
});

test("gemini client maps errors", async () => {
  const bad = async () => jsonRes(400, { error: { message: "API key not valid. Please pass a valid API key." } });
  await assert.rejects(listModels("k", { fetchImpl: bad }), /rejected/);
  const limited = async () => jsonRes(429, {});
  await assert.rejects(generateJson("k", { model: "m", system: "", prompt: "", schema: {} }, { fetchImpl: limited }), /rate limit/);
});

test("listModels filters to text generation models", async () => {
  const fetchImpl = async () =>
    jsonRes(200, {
      models: [
        { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
        { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
        { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
        { name: "models/gemma-3-27b-it", supportedGenerationMethods: ["generateContent"] },
      ],
    });
  const models = await listModels("k", { fetchImpl });
  assert.deepEqual(models.map((m) => m.id), ["gemini-2.5-flash"]);
});
