import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney, formatPercent, guessCurrency, parsePrice } from "../src/lib/money.js";
import {
  MAX_ITEMS,
  OTHER_NAME,
  accountedDestinations,
  buildPrompt,
  entityKey,
  normalizeBreakdown,
} from "../src/lib/breakdown.js";
import { errorFromResponse, generateJson, listModels } from "../src/lib/gemini.js";
import { pickDefaultModel } from "../src/lib/models.js";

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

test("entityKey matches the same recipient across wording variants", () => {
  assert.equal(entityKey("Kim Kardashian"), "kim kardashian");
  assert.equal(entityKey("Kim Kardashian (co-founder, ~30% stake)"), "kim kardashian");
  assert.equal(entityKey("Kim Kardashian - founder pay"), "kim kardashian");
  assert.equal(entityKey("Amazon.com, Inc."), "amazon com");
  assert.equal(entityKey("The Coca-Cola Company"), "coca cola");
  assert.equal(entityKey("Beyoncé"), entityKey("Beyonce"));
  assert.notEqual(entityKey("Amazon employees (wages & benefits)"), entityKey("Amazon"));
  assert.notEqual(entityKey("Skims operating costs"), entityKey("Skims"));
});

// Regression: level 1 paid Kim Kardashian $3 of a $68 Skims purchase, then drilling into the
// sibling "Skims operating costs" paid her another $5.
const skimsLevel1 = normalizeBreakdown(
  {
    items: [
      { name: "Skims operating costs", share: 45, confidence: "medium" },
      { name: "Contract manufacturers", share: 30, confidence: "medium" },
      { name: "Kim Kardashian (co-founder)", share: 4.4, confidence: "low" },
      { name: "Payment processors", share: 3, confidence: "medium" },
    ],
  },
  68
);
const skimsPath = (drillName) => {
  const item = skimsLevel1.items.find((i) => i.name === drillName);
  return [
    { name: "Your purchase", amount: 68, currency: "USD", purchase: { title: "Skims Fits Everybody Bodysuit", siteName: "Skims" } },
    {
      name: item.name,
      amount: item.amount,
      share: item.share,
      siblings: skimsLevel1.items.filter((i) => i !== item && i.drillable).map(({ name, amount, share }) => ({ name, amount, share })),
    },
  ];
};

test("drill-down prompt lists sibling destinations as already accounted for", () => {
  const path = skimsPath("Skims operating costs");
  const accounted = accountedDestinations(path);
  assert.deepEqual(
    accounted.map((a) => a.name),
    ["Contract manufacturers", "Kim Kardashian (co-founder)", "Payment processors"]
  );
  assert.ok(!accounted.some((a) => a.name === OTHER_NAME));
  const p = buildPrompt(path);
  assert.match(p, /Already accounted for/);
  assert.match(p, /- Kim Kardashian \(co-founder\): \$2\.99 \(4\.4% of step 1\)/);
  assert.match(p, /Do NOT list any of these again/);
  // First drill level from the root has no siblings block when nothing was alongside it.
  assert.doesNotMatch(buildPrompt([path[0], { ...path[1], siblings: [] }]), /Already accounted for/);
});

test("drill-down never pays an already-counted sibling again", () => {
  const path = skimsPath("Skims operating costs");
  const opex = normalizeBreakdown(
    {
      items: [
        { name: "Skims employees (wages & benefits)", share: 40, explanation: "staff", confidence: "medium" },
        { name: "Marketing & influencer agencies", share: 30, explanation: "ads", confidence: "medium" },
        { name: "Kim Kardashian (founder compensation)", share: 16.3, explanation: "profit share", confidence: "low" },
        { name: "Warehouse & logistics vendors", share: 10, explanation: "3PL", confidence: "medium" },
      ],
    },
    path[1].amount,
    { exclude: accountedDestinations(path) }
  );
  assert.ok(!opex.items.some((i) => entityKey(i.name) === "kim kardashian"), "Kim must not reappear");
  const other = opex.items.at(-1);
  assert.equal(other.name, OTHER_NAME);
  assert.equal(other.drillable, false);
  assert.ok(Math.abs(other.share - (16.3 + 3.7)) < 1e-9, "folded share stays in the total, unattributed");
  assert.match(other.explanation, /Kim Kardashian \(co-founder\).*already counted/);
  const sum = opex.items.reduce((s, i) => s + i.amount, 0);
  assert.ok(Math.abs(sum - path[1].amount) < 1e-9, "level still adds up to the parent amount");
});

test("accountedDestinations collects siblings from every ancestor level", () => {
  const path = [
    { name: "Your purchase", amount: 100, currency: "USD", purchase: {} },
    { name: "Amazon", amount: 30, share: 30, siblings: [{ name: "Seller", amount: 60, share: 60 }] },
    {
      name: "Shareholders (retained profit)",
      amount: 3,
      share: 10,
      siblings: [
        { name: "Jeff Bezos", amount: 0.3, share: 1 },
        { name: "seller", amount: 1, share: 3.3 }, // duplicate of a level-1 sibling
        { name: "Amazon (AWS)", amount: 1, share: 3.3 }, // collides with a chain node: ambiguous, skipped
      ],
    },
  ];
  const accounted = accountedDestinations(path);
  assert.deepEqual(accounted.map((a) => [a.name, a.step]), [["Seller", 1], ["Jeff Bezos", 2]]);
  assert.match(buildPrompt(path), /- Jeff Bezos: \$0\.3 \(1% of step 2\)/);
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
