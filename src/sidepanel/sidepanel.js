import { extractProductInfo } from "../extract.js";
import { BREAKDOWN_SCHEMA, SYSTEM_INSTRUCTION, buildPrompt, normalizeBreakdown } from "../lib/breakdown.js";
import { generateJson, listModels, pickDefaultModel } from "../lib/gemini.js";
import { formatMoney, guessCurrency, parsePrice } from "../lib/money.js";
import { renderChart, renderTable } from "./chart.js";

// ---------------------------------------------------------------------------
// Secret handling: the API key lives ONLY in this module-scoped variable.
// It is not exported, not attached to window, not written to chrome.storage,
// localStorage, IndexedDB, or cookies. It disappears when the panel closes.
// ---------------------------------------------------------------------------
let apiKey = null;

const state = {
  model: null,
  purchase: null, // scraped/edited product info
  path: [], // [rootNode, ...drilledItems]
  cache: new Map(), // in-memory only; cleared on each new trace
  inflight: null, // AbortController for the current Gemini request
};

const $ = (id) => document.getElementById(id);
const ui = {
  keyForm: $("key-form"),
  keyInput: $("key-input"),
  keyActive: $("key-active"),
  keyForget: $("key-forget"),
  keyError: $("key-error"),
  modelSelect: $("model-select"),
  rescan: $("rescan"),
  scanStatus: $("scan-status"),
  purchaseForm: $("purchase-form"),
  fTitle: $("f-title"),
  fSite: $("f-site"),
  fSeller: $("f-seller"),
  fAmount: $("f-amount"),
  fCurrency: $("f-currency"),
  traceBtn: $("trace-btn"),
  results: $("results"),
  breadcrumb: $("breadcrumb"),
  nodeTitle: $("node-title"),
  nodeSummary: $("node-summary"),
  loading: $("loading"),
  nodeError: $("node-error"),
  chart: $("chart"),
  chartHint: $("chart-hint"),
  caveat: $("node-caveat"),
  tableView: $("table-view"),
  tableBody: $("table-body"),
  tooltip: $("tooltip"),
};

const setText = (node, text) => {
  node.textContent = text || "";
  node.hidden = !text;
};

// ---------------------------------------------------------------- API key
ui.keyForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const candidate = ui.keyInput.value.trim();
  ui.keyInput.value = ""; // don't leave the secret sitting in the DOM
  if (!candidate) return;
  setText(ui.keyError, "");
  const btn = ui.keyForm.querySelector("button");
  btn.disabled = true;
  try {
    const models = await listModels(candidate); // doubles as a key check
    if (!models.length) throw new Error("This key has no Gemini text models available.");
    apiKey = candidate;
    populateModels(models);
    ui.keyForm.hidden = true;
    ui.keyActive.hidden = false;
  } catch (err) {
    setText(ui.keyError, err.message || String(err));
  } finally {
    btn.disabled = false;
  }
});

ui.keyForget.addEventListener("click", () => {
  apiKey = null;
  state.inflight?.abort();
  ui.modelSelect.replaceChildren();
  ui.keyActive.hidden = true;
  ui.keyForm.hidden = false;
  ui.keyInput.focus();
});

function populateModels(models) {
  ui.modelSelect.replaceChildren(
    ...models.map((m) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.id;
      opt.title = m.label;
      return opt;
    })
  );
  state.model = pickDefaultModel(models);
  ui.modelSelect.value = state.model;
}
ui.modelSelect.addEventListener("change", () => (state.model = ui.modelSelect.value));

// ---------------------------------------------------------------- Page capture
function applyCapture(record) {
  if (!record) {
    setText(ui.scanStatus, "Open a product page and click the Dollar Trace toolbar icon to read it, or fill this in yourself.");
    return;
  }
  if (record.error || !record.info) {
    setText(ui.scanStatus, "Couldn't read that page (browser pages and the Web Store are off limits). Fill in the details yourself.");
    return;
  }
  const info = record.info;
  state.purchase = info;
  ui.fTitle.value = info.title || "";
  ui.fSite.value = info.siteName || info.hostname || "";
  ui.fSeller.value = info.seller || "";
  const amount = parsePrice(info.priceText);
  ui.fAmount.value = amount != null ? String(amount) : "";
  ui.fCurrency.value = guessCurrency(info.priceText, info.currency);
  setText(
    ui.scanStatus,
    amount != null
      ? `Read from ${info.hostname}. Check the details, then trace.`
      : `Read from ${info.hostname}, but no price found. Enter the amount you're paying.`
  );
}

async function rescanActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractProductInfo });
    applyCapture({ tabId: tab.id, info: res?.result ?? null, capturedAt: Date.now() });
  } catch {
    // activeTab access lapses when the tab navigates; a fresh toolbar click restores it.
    setText(ui.scanStatus, "No access to this tab. Click the Dollar Trace toolbar icon (or Alt+Shift+D) on the product page.");
  }
}
ui.rescan.addEventListener("click", rescanActiveTab);

if (globalThis.chrome?.storage?.session) {
  chrome.storage.session.get("capturedPage").then(({ capturedPage }) => applyCapture(capturedPage));
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.capturedPage) applyCapture(changes.capturedPage.newValue);
  });
} else {
  applyCapture(null);
}

// ---------------------------------------------------------------- Tracing
ui.purchaseForm.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!apiKey) {
    setText(ui.keyError, "Enter your Gemini API key first.");
    ui.keyInput.focus();
    return;
  }
  const amount = Number(ui.fAmount.value);
  if (!(amount > 0)) return;
  const currency = ui.fCurrency.value.trim().toUpperCase() || "USD";
  const base = state.purchase || {};
  const purchase = {
    ...base,
    title: ui.fTitle.value.trim(),
    siteName: ui.fSite.value.trim(),
    seller: ui.fSeller.value.trim(),
  };
  state.cache.clear();
  state.path = [{ name: "Your purchase", amount, currency, purchase }];
  ui.results.hidden = false;
  loadCurrentNode();
});

function drillInto(item) {
  state.path.push({ name: item.name, amount: item.amount, share: item.share, explanation: item.explanation });
  loadCurrentNode();
  ui.results.scrollIntoView({ behavior: "smooth", block: "start" });
}

function jumpTo(index) {
  state.path = state.path.slice(0, index + 1);
  loadCurrentNode();
}

function cacheKey() {
  return JSON.stringify([state.model, state.path.map((n) => n.name)]);
}

async function loadCurrentNode() {
  const root = state.path[0];
  const node = state.path[state.path.length - 1];
  const currency = root.currency;

  renderBreadcrumb();
  ui.nodeTitle.textContent =
    state.path.length === 1
      ? `Where your ${formatMoney(root.amount, currency)} goes`
      : `Where the ${formatMoney(node.amount, currency)} to ${node.name} goes`;
  setText(ui.nodeSummary, "");
  setText(ui.nodeError, "");
  setText(ui.caveat, "");
  ui.chart.replaceChildren();
  ui.chartHint.hidden = true;
  ui.tableView.hidden = true;
  ui.tooltip.hidden = true;

  state.inflight?.abort();
  state.inflight = null;
  ui.loading.hidden = true;
  ui.traceBtn.disabled = false;
  const key = cacheKey();
  let data = state.cache.get(key);

  if (!data) {
    if (!apiKey) {
      setText(ui.nodeError, "Your API key was cleared. Enter it again to continue.");
      return;
    }
    const ctrl = new AbortController();
    state.inflight = ctrl;
    ui.loading.hidden = false;
    ui.traceBtn.disabled = true;
    try {
      const raw = await generateJson(
        apiKey,
        { model: state.model, system: SYSTEM_INSTRUCTION, prompt: buildPrompt(state.path), schema: BREAKDOWN_SCHEMA },
        { signal: ctrl.signal }
      );
      data = normalizeBreakdown(raw, node.amount);
      state.cache.set(key, data);
    } catch (err) {
      if (err.name === "AbortError") return;
      setText(ui.nodeError, err.message || String(err));
      return;
    } finally {
      if (state.inflight === ctrl) {
        state.inflight = null;
        ui.loading.hidden = true;
        ui.traceBtn.disabled = false;
      }
    }
    if (key !== cacheKey()) return; // user navigated elsewhere meanwhile
  }

  setText(ui.nodeSummary, data.summary);
  setText(ui.caveat, data.caveat);
  renderChart(ui.chart, data.items, currency, { onSelect: drillInto, tooltip: ui.tooltip });
  renderTable(ui.tableBody, data.items, currency);
  ui.tableView.hidden = false;
  ui.chartHint.hidden = !data.items.some((it) => it.drillable);
}

function renderBreadcrumb() {
  const currency = state.path[0].currency;
  ui.breadcrumb.replaceChildren(
    ...state.path.map((n, i) => {
      const li = document.createElement("li");
      const label = `${n.name} (${formatMoney(n.amount, currency)})`;
      if (i === state.path.length - 1) {
        const span = document.createElement("span");
        span.setAttribute("aria-current", "page");
        span.textContent = label;
        li.append(span);
      } else {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", () => jumpTo(i));
        li.append(b);
      }
      return li;
    })
  );
}
