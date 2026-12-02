import { test } from "node:test";
import assert from "node:assert/strict";
import { errorFromResponse } from "../src/lib/gemini.js";
import {
  AUTO,
  MAX_AUTO_ATTEMPTS,
  ModelHealth,
  autoCandidates,
  describeModel,
  groupModels,
  modelBlurb,
  rankModels,
  runWithFallback,
} from "../src/lib/models.js";

const ids = (...list) => list.map((id) => ({ id }));
const LINEUP = ids(
  "gemini-2.0-flash",
  "gemini-2.0-flash-001",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
  "gemini-3-flash-preview",
  "gemini-3-pro-preview",
  "gemini-flash-latest"
);

test("describeModel classifies family and stability", () => {
  assert.deepEqual(describeModel("gemini-2.5-flash-lite"), { id: "gemini-2.5-flash-lite", version: 2.5, family: "flash-lite", preview: false });
  assert.equal(describeModel("gemini-3-pro-preview").preview, true);
  assert.equal(describeModel("gemini-flash-latest").preview, true); // alias may point at a preview
  assert.equal(describeModel("gemini-2.5-pro").family, "pro");
});

test("rankModels orders by accuracy/latency tradeoff, stable first", () => {
  assert.deepEqual(
    rankModels(LINEUP).map((d) => d.id),
    [
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-flash-latest",
      "gemini-2.5-pro",
      "gemini-2.0-flash", // older generation: often closed to new keys
      "gemini-2.0-flash-001",
      "gemini-3-pro-preview",
    ]
  );
});

test("groupModels: newest stable per family is recommended", () => {
  const g = groupModels(LINEUP);
  assert.deepEqual(g.recommended.map((d) => d.id), ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro"]);
  assert.deepEqual(g.preview.map((d) => d.id), ["gemini-3-flash-preview", "gemini-flash-latest", "gemini-3-pro-preview"]);
  assert.deepEqual(g.older.map((d) => d.id), ["gemini-2.0-flash", "gemini-2.0-flash-001"]);
  assert.match(modelBlurb("gemini-3-flash-preview"), /often overloaded/);
  assert.match(modelBlurb("gemini-2.0-flash", { older: true }), /new API keys/);
  assert.match(modelBlurb("gemini-2.5-pro"), /slow/);
});

test("errorFromResponse distinguishes busy, rate, quota, no-free-tier and unavailable", () => {
  const e = (status, error) => errorFromResponse(status, { error });
  assert.equal(e(503, { message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" }).kind, "busy");
  const rate = e(429, {
    message: "Resource has been exhausted",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "37s" },
    ],
  });
  assert.equal(rate.kind, "rate");
  assert.equal(rate.retryAfterMs, 37_000);
  assert.equal(
    e(429, { details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] }).kind,
    "quota"
  );
  assert.equal(e(429, { message: "Quota exceeded for metric: ...free_tier_requests, limit: 0, model: gemini-2.5-pro" }).kind, "no-free-tier");
  assert.equal(e(404, { message: "This model models/gemini-2.0-flash is no longer available to new users." }).kind, "unavailable");
  assert.equal(e(400, { message: "API key not valid." }).kind, "auth");
  assert.equal(e(403, { message: "Generative Language API has not been used in project 1 or it is disabled." }).kind, "auth");
  assert.equal(e(400, { message: "Invalid JSON payload" }).kind, "error");
  assert.equal(errorFromResponse(429, null).kind, "rate");
});

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}
const fail = (kind, extra = {}) => Object.assign(new Error(kind), { kind, ...extra });

test("ModelHealth: busy models cool down, unavailable ones stay excluded", () => {
  const c = clock();
  const h = new ModelHealth({ now: c.now });
  h.record("a", fail("busy"));
  h.record("b", fail("rate", { retryAfterMs: 5000 }));
  h.record("c", fail("no-free-tier"));
  h.record("d", fail("error")); // not model-specific: not remembered
  assert.equal(h.status("a").kind, "busy");
  assert.equal(h.status("d"), null);
  c.advance(5000);
  assert.equal(h.status("b"), null);
  c.advance(60_000);
  assert.equal(h.status("a"), null);
  assert.ok(h.isExcluded("c"));
});

test("autoCandidates: healthy first, cooling next (soonest first), excluded never", () => {
  const c = clock();
  const h = new ModelHealth({ now: c.now });
  const models = ids("gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro", "gemini-3-flash-preview");
  h.record("gemini-2.5-flash", fail("busy"));
  h.record("gemini-2.5-flash-lite", fail("rate", { retryAfterMs: 1000 }));
  h.record("gemini-2.5-pro", fail("no-free-tier"));
  assert.deepEqual(autoCandidates(models, h), ["gemini-3-flash-preview", "gemini-2.5-flash-lite", "gemini-2.5-flash"]);
});

test("runWithFallback switches on model-specific errors and reports what it skipped", async () => {
  const h = new ModelHealth();
  const calls = [];
  const switches = [];
  const out = await runWithFallback(
    ["m1", "m2", "m3"],
    async (m) => {
      calls.push(m);
      if (m === "m1") throw fail("busy");
      if (m === "m2") throw fail("unavailable");
      return `ok from ${m}`;
    },
    { health: h, onSwitch: (skipped, next) => switches.push(next) }
  );
  assert.equal(out.result, "ok from m3");
  assert.equal(out.model, "m3");
  assert.deepEqual(out.skipped.map((s) => [s.model, s.kind]), [["m1", "busy"], ["m2", "unavailable"]]);
  assert.deepEqual(switches, ["m2", "m3"]);
  assert.ok(h.isExcluded("m2"));
  assert.equal(h.status("m1").kind, "busy");
});

test("runWithFallback stops on errors that would fail on every model", async () => {
  const calls = [];
  await assert.rejects(
    runWithFallback(["m1", "m2"], async (m) => {
      calls.push(m);
      throw fail("auth");
    }),
    /auth/
  );
  assert.deepEqual(calls, ["m1"]);

  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(runWithFallback(["m1", "m2"], async () => Promise.reject(abort)), { name: "AbortError" });
});

test("runWithFallback caps attempts and explains failures", async () => {
  const calls = [];
  await assert.rejects(
    runWithFallback(["a", "b", "c", "d", "e"], async (m) => {
      calls.push(m);
      throw fail("busy");
    }),
    /Tried 3 models: a is overloaded.*Wait a minute/
  );
  assert.equal(calls.length, MAX_AUTO_ATTEMPTS);

  // Manual choice: one try, specific advice.
  await assert.rejects(
    runWithFallback(["gemini-2.5-pro"], async () => Promise.reject(fail("no-free-tier")), { auto: false }),
    /gemini-2\.5-pro isn't in the free tier for your key\. Pick another model, or choose Auto/
  );
  await assert.rejects(
    runWithFallback(["x"], async () => Promise.reject(fail("rate", { retryAfterMs: 12_000 })), { auto: false }),
    /Try again in about 12 s, or choose Auto/
  );
  await assert.rejects(runWithFallback([], async () => 1), /None of the Gemini models/);
  assert.equal(AUTO, "auto");
});
