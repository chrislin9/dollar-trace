import { extractProductInfo } from "../extract.js";
import { BREAKDOWN_SCHEMA, SYSTEM_INSTRUCTION, buildPrompt } from "../lib/breakdown.js";
import { buildChatRequest, historyTextForReply, normalizeChatResponse, viewingLabel } from "../lib/chat.js";
import { generateJson, listModels } from "../lib/gemini.js";
import {
  AUTO,
  ModelHealth,
  autoCandidates,
  describeFailure,
  groupModels,
  modelBlurb,
  modelTag,
  pickDefaultModel,
  runWithFallback,
} from "../lib/models.js";
import { formatMoney, formatPercent, guessCurrency, parsePrice } from "../lib/money.js";
import { applyRevisions, buildPath, createTrace, levelTitle, pathKey, setLevel, snapshotLevels, validPrefix } from "../lib/tree.js";
import { renderChart, renderTable } from "./chart.js";

// ---------------------------------------------------------------------------
// Secret handling: the API key lives ONLY in this module-scoped variable.
// It is not exported, not attached to window, not written to chrome.storage,
// localStorage, IndexedDB, or cookies. It disappears when the panel closes.
// ---------------------------------------------------------------------------
let apiKey = null;

const state = {
  model: AUTO, // AUTO or a model id the user picked
  models: [], // text models this key can list: [{ id, label }]
  health: new ModelHealth(), // what went wrong with which model this session (reset with the key)
  purchase: null, // scraped/edited product info
  trace: null, // money tree for the current trace (in memory only; replaced on each new trace)
  names: [], // drilled path being viewed: [] = top level, ["Amazon"] = below the Amazon bar, ...
  inflight: null, // AbortController for the current level request
  chat: newChat(),
};

// One conversation per trace. The Gemini REST API keeps no session, so earlier turns are
// resent with each question (see lib/chat.js).
function newChat() {
  return {
    history: [], // [{ role: "user" | "model", text }]
    inflight: null, // AbortController for the pending question
    undo: null, // { levels, names, historyIndex, button } for the latest applied update
  };
}

const $ = (id) => document.getElementById(id);
const ui = {
  keyForm: $("key-form"),
  keyInput: $("key-input"),
  keyActive: $("key-active"),
  keyForget: $("key-forget"),
  keyError: $("key-error"),
  modelSelect: $("model-select"),
  modelHint: $("model-hint"),
  modelNote: $("model-note"),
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
  nodeRevision: $("node-revision"),
  chatSection: $("chat-section"),
  chatLog: $("chat-log"),
  chatForm: $("chat-form"),
  chatInput: $("chat-input"),
  chatSend: $("chat-send"),
  chatNew: $("chat-new"),
  chatLoading: $("chat-loading"),
  chatError: $("chat-error"),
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
  state.chat.inflight?.abort();
  ui.modelSelect.replaceChildren();
  state.models = [];
  setText(ui.modelNote, "");
  ui.keyActive.hidden = true;
  ui.keyForm.hidden = false;
  ui.keyInput.focus();
});

// ---------------------------------------------------------------- Model choice
// "Auto" (the default) tries the best-ranked model first and moves on when one is busy,
// rate-limited, or not available to this key; see lib/models.js.
function populateModels(models) {
  state.models = models;
  state.health = new ModelHealth(); // a new key may have different access and quota
  state.model = AUTO;
  setText(ui.modelNote, "");
  renderModelOptions();
}

function renderModelOptions() {
  const { recommended, preview, older } = groupModels(state.models);
  const auto = document.createElement("option");
  auto.value = AUTO;
  auto.textContent = "Auto: best available (recommended)";
  const option = (d) => {
    const opt = document.createElement("option");
    opt.value = d.id;
    const status = state.health.status(d.id);
    const tag = modelTag(d.id);
    let text = tag ? `${d.label} · ${tag}` : d.label;
    if (status?.until === Infinity) text += " (not available to your key)";
    else if (status) text += " (busy, try again soon)";
    opt.textContent = text;
    opt.title = d.id;
    opt.disabled = status?.until === Infinity && d.id !== state.model;
    return opt;
  };
  const group = (label, list) => {
    const g = document.createElement("optgroup");
    g.label = label;
    g.append(...list.map(option));
    return g;
  };
  ui.modelSelect.replaceChildren(
    auto,
    ...[
      ["Recommended", recommended],
      ["Preview (newest, often busy)", preview],
      ["Older (may be closed to new keys)", older],
    ]
      .filter(([, list]) => list.length)
      .map(([label, list]) => group(label, list))
  );
  ui.modelSelect.value = state.model;
  renderModelHint();
}

function renderModelHint() {
  const id = state.model;
  if (id === AUTO) {
    const first = autoCandidates(state.models, state.health)[0] || pickDefaultModel(state.models);
    setText(
      ui.modelHint,
      `Balances accuracy and speed. Starts with ${first} and switches automatically if a model is busy, rate-limited, or not available to your key.`
    );
    return;
  }
  const { older } = groupModels(state.models);
  setText(ui.modelHint, modelBlurb(id, { older: older.some((d) => d.id === id) }));
}

ui.modelSelect.addEventListener("change", () => {
  state.model = ui.modelSelect.value;
  setText(ui.modelNote, "");
  renderModelHint();
});

/**
 * generateJson with the chosen model, or in Auto mode with fallback across models.
 * Updates the dropdown afterwards so busy or unavailable models are marked.
 */
async function ask(params, signal) {
  const auto = state.model === AUTO;
  const candidates = auto ? autoCandidates(state.models, state.health) : [state.model];
  try {
    const { result, model, skipped } = await runWithFallback(
      candidates,
      (model) => generateJson(apiKey, { ...params, model }, { signal }),
      {
        health: state.health,
        auto,
        onSwitch: (skippedSoFar, next) =>
          setText(ui.modelNote, `${describeFailure(skippedSoFar.at(-1).model, skippedSoFar.at(-1).kind)}. Trying ${next}…`),
      }
    );
    if (auto) {
      const why = skipped.map((s) => describeFailure(s.model, s.kind)).join("; ");
      setText(ui.modelNote, `Last answer from ${model}${why ? ` (${why})` : ""}.`);
    }
    return result;
  } catch (err) {
    if (err.name !== "AbortError") setText(ui.modelNote, "");
    throw err;
  } finally {
    renderModelOptions();
  }
}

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
  state.trace = createTrace({ amount, currency, purchase });
  state.names = [];
  resetChat();
  ui.results.hidden = false;
  ui.chatSection.hidden = false;
  loadCurrentNode();
});

function drillInto(item) {
  state.names = [...state.names, item.name];
  loadCurrentNode();
  ui.results.scrollIntoView({ behavior: "smooth", block: "start" });
}

function jumpTo(names) {
  state.names = names;
  loadCurrentNode();
}

/** Show the viewed level from the tree, fetching it first if it hasn't been analyzed yet. */
async function loadCurrentNode() {
  state.inflight?.abort();
  state.inflight = null;
  ui.loading.hidden = true;
  ui.traceBtn.disabled = false;

  const trace = state.trace;
  state.names = validPrefix(trace, state.names);
  const names = state.names;
  const key = pathKey(names);
  renderCurrent();
  if (trace.levels.get(key)?.data) return;

  if (!apiKey) {
    setText(ui.nodeError, "Your API key was cleared. Enter it again to continue.");
    return;
  }
  const ctrl = new AbortController();
  state.inflight = ctrl;
  ui.loading.hidden = false;
  ui.traceBtn.disabled = true;
  try {
    const raw = await ask(
      { system: SYSTEM_INSTRUCTION, prompt: buildPrompt(buildPath(trace, names)), schema: BREAKDOWN_SCHEMA },
      ctrl.signal
    );
    // The parent may have been revised from the chat meanwhile; only keep the answer if
    // its bar still exists (setLevel derives amounts from the current tree either way).
    if (buildPath(trace, names)) setLevel(trace, names, raw);
  } catch (err) {
    if (err.name === "AbortError") return;
    if (trace === state.trace && key === pathKey(state.names)) setText(ui.nodeError, err.message || String(err));
    return;
  } finally {
    if (state.inflight === ctrl) {
      state.inflight = null;
      ui.loading.hidden = true;
      ui.traceBtn.disabled = false;
    }
  }
  if (trace === state.trace && key === pathKey(state.names)) renderCurrent();
}

/** Render the viewed level from the tree (no network). Safe to call after any tree change. */
function renderCurrent() {
  const path = buildPath(state.trace, state.names);
  const level = state.trace.levels.get(pathKey(state.names));
  const currency = state.trace.root.currency;

  renderBreadcrumb(path);
  ui.nodeTitle.textContent = levelTitle(path);
  setText(ui.nodeError, "");
  ui.tooltip.hidden = true;

  const data = level?.data;
  setText(ui.nodeSummary, data?.summary);
  setText(ui.caveat, data?.caveat);
  setText(ui.nodeRevision, level?.lastChange ? `Updated from the conversation: ${level.lastChange.reason}` : "");
  if (!data) {
    ui.chart.replaceChildren();
    ui.chartHint.hidden = true;
    ui.tableView.hidden = true;
    return;
  }
  renderChart(ui.chart, data.items, currency, { onSelect: drillInto, tooltip: ui.tooltip });
  renderTable(ui.tableBody, data.items, currency);
  ui.tableView.hidden = false;
  ui.chartHint.hidden = !data.items.some((it) => it.drillable);
}

function renderBreadcrumb(path) {
  const currency = path[0].currency ?? state.trace.root.currency;
  ui.breadcrumb.replaceChildren(
    ...path.map((n, i) => {
      const li = document.createElement("li");
      const label = `${n.name} (${formatMoney(n.amount, currency)})`;
      if (i === path.length - 1) {
        const span = document.createElement("span");
        span.setAttribute("aria-current", "page");
        span.textContent = label;
        li.append(span);
      } else {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", () => jumpTo(state.names.slice(0, i)));
        li.append(b);
      }
      return li;
    })
  );
}

// ---------------------------------------------------------------- Follow-up questions
const pathLabel = (names) => ["Your purchase", ...names].join(" › ");

function resetChat() {
  state.chat.inflight?.abort();
  state.chat = newChat();
  ui.chatLog.replaceChildren();
  ui.chatLoading.hidden = true;
  ui.chatSend.disabled = false;
  ui.chatNew.hidden = true;
  setText(ui.chatError, "");
}
ui.chatNew.addEventListener("click", () => {
  resetChat();
  ui.chatInput.focus();
});

ui.chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    ui.chatForm.requestSubmit();
  }
});

ui.chatForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = ui.chatInput.value.trim();
  if (!question || !state.trace || state.chat.inflight) return;
  if (!apiKey) {
    setText(ui.chatError, "Enter your Gemini API key first.");
    return;
  }
  const trace = state.trace;
  const chat = state.chat;
  const askedAt = viewingLabel(state.names);
  const req = buildChatRequest(trace, state.names, chat.history, question);

  setText(ui.chatError, "");
  ui.chatInput.value = "";
  const userMsg = appendMessage("user", question);
  ui.chatNew.hidden = false;
  const ctrl = new AbortController();
  chat.inflight = ctrl;
  ui.chatLoading.hidden = false;
  ui.chatSend.disabled = true;
  try {
    const raw = await ask({ system: req.system, contents: req.contents, schema: req.schema }, ctrl.signal);
    if (chat !== state.chat || trace !== state.trace) return;
    const reply = normalizeChatResponse(raw, req.ids);

    let result = null;
    let before = null;
    if (reply.revisions.length) {
      before = { levels: snapshotLevels(trace), names: [...state.names] };
      result = applyRevisions(trace, reply.revisions, state.names);
      if (result.applied.length) showUpdatedTree(result.viewNames);
    }
    chat.history.push(
      { role: "user", text: question, viewing: askedAt },
      { role: "model", text: historyTextForReply(reply.answer, result, reply.sources) }
    );
    renderReply(reply, result, before, chat.history.length - 1);
  } catch (err) {
    if (err.name === "AbortError") return;
    if (chat !== state.chat) return;
    userMsg.classList.add("failed");
    setText(ui.chatError, err.message || String(err));
    if (!ui.chatInput.value) ui.chatInput.value = question; // let the user retry
  } finally {
    if (chat.inflight === ctrl) {
      chat.inflight = null;
      ui.chatLoading.hidden = true;
      ui.chatSend.disabled = false;
    }
  }
});

/** Re-render after the tree changed under the viewed level (revision or undo). */
function showUpdatedTree(viewNames) {
  const sameView = pathKey(viewNames) === pathKey(state.names);
  state.names = viewNames;
  // loadCurrentNode aborts any in-flight level request, so only use it when needed.
  if (sameView && (state.inflight || state.trace.levels.get(pathKey(viewNames))?.data)) renderCurrent();
  else loadCurrentNode();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text; // model text is never parsed as HTML
  return node;
}

function appendMessage(role, text) {
  const li = el("li", `msg ${role}`);
  li.append(el("div", "msg-who", role === "user" ? "You" : "Gemini"), el("p", "msg-text", text));
  ui.chatLog.append(li);
  li.scrollIntoView({ behavior: "smooth", block: "nearest" });
  return li;
}

function renderSources(sources) {
  const box = el("div", "sources");
  box.append(el("div", "sources-head", "Sources"));
  const list = el("ul");
  for (const src of sources) {
    const item = el("li");
    if (src.url) {
      const a = el("a", null, src.name); // text only; the URL was checked to be http(s)
      a.href = src.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.title = src.url;
      item.append(a);
    } else {
      item.append(el("span", "source-name", src.name));
    }
    if (src.where) item.append(el("div", "source-where", src.where));
    list.append(item);
  }
  box.append(list);
  return box;
}

function renderReply({ answer, sources }, result, before, historyIndex) {
  const li = appendMessage("model", answer);
  if (sources.length) li.append(renderSources(sources));
  if (!result) return;

  if (result.applied.length) {
    const box = el("div", "update");
    box.append(el("div", "update-head", `Updated ${result.applied.length === 1 ? "1 level" : `${result.applied.length} levels`}`));
    const list = el("ul");
    for (const a of result.applied) {
      const item = el("li");
      const link = el("button", "link", a.title);
      link.type = "button";
      link.addEventListener("click", () => jumpTo(validPrefix(state.trace, a.names)));
      item.append(link, el("div", "update-reason", a.reason));
      const changes = [
        ...a.changed.map((c) => `${c.name}: ${formatPercent(c.from)} → ${formatPercent(c.to)}`),
        ...a.added.map((c) => `Added ${c.name} (${formatPercent(c.share)})`),
        ...a.removed.map((n) => `Removed ${n}`),
        ...a.renamed.map((r) => `Renamed ${r.from} → ${r.to}`),
      ];
      if (changes.length) {
        const ul = el("ul", "update-changes");
        ul.append(...changes.map((c) => el("li", null, c)));
        item.append(ul);
      }
      list.append(item);
    }
    box.append(list);
    if (result.recalculated) {
      box.append(el("p", "hint", `Amounts in ${result.recalculated} deeper ${result.recalculated === 1 ? "level were" : "levels were"} recalculated to match.`));
    }
    if (result.droppedLevels) {
      box.append(el("p", "hint", `${result.droppedLevels} drilled-down ${result.droppedLevels === 1 ? "level was" : "levels were"} removed because the bar above no longer exists.`));
    }
    const undo = el("button", "link undo", "Undo these updates");
    undo.type = "button";
    undo.addEventListener("click", () => undoUpdate());
    box.append(undo);
    li.append(box);

    state.chat.undo?.button.replaceWith(el("span", "hint", "Undo is only available for the latest update."));
    state.chat.undo = { ...before, historyIndex, button: undo };
  }
  for (const s of result.skipped) {
    li.append(el("p", "hint", `Couldn't apply a proposed update to "${pathLabel(s.names)}": ${s.why}`));
  }
}

function undoUpdate() {
  const u = state.chat.undo;
  if (!u) return;
  state.trace.levels = u.levels;
  const turn = state.chat.history[u.historyIndex];
  if (turn) turn.text += "\n[The user undid these updates; the tree is back to how it was before them.]";
  u.button.replaceWith(el("span", "hint", "Updates undone."));
  state.chat.undo = null;
  // Stay where the user is if that level exists in the restored tree; otherwise go back
  // to where they were before the update (e.g. the update had renamed the viewed bar).
  const here = validPrefix(state.trace, state.names);
  showUpdatedTree(here.length === state.names.length ? here : validPrefix(state.trace, u.names));
}
