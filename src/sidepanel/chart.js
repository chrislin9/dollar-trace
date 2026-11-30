import { formatMoney, formatPercent } from "../lib/money.js";

// All model-provided text is inserted with textContent (never innerHTML), so a
// malicious product page that steers the model's output can't inject markup/script.
function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

/**
 * Ranked horizontal bar chart for one level of the money tree.
 * Bars are scaled to the largest share so small destinations stay visible;
 * every bar carries its exact % and absolute amount at the tip.
 */
/** "was 4.4%" / "new" marker for items changed by the latest revision of their level. */
export function changeNote(it) {
  if (it.isNew) return "new";
  if (it.prevShare != null) return `was ${formatPercent(it.prevShare)}`;
  return "";
}

export function renderChart(container, items, currency, { onSelect, tooltip }) {
  container.replaceChildren();
  const max = Math.max(...items.map((it) => it.share), 1);

  for (const it of items) {
    const money = formatMoney(it.amount, currency);
    const pct = formatPercent(it.share);
    const row = el("button", {
      type: "button",
      class: "bar-row",
      role: "listitem",
      "data-drillable": String(it.drillable),
      "aria-label": `${it.name}: ${pct}${changeNote(it) ? ` (${changeNote(it)})` : ""}, ${money}. ${it.explanation}${
        it.drillable ? " Activate to see where this money goes." : ""
      }`,
    });
    if (!it.drillable) row.setAttribute("aria-disabled", "true");

    const label = el("div", { class: "bar-label" });
    label.append(el("span", { class: "bar-name" }, it.name));
    if (it.confidence && it.drillable) label.append(el("span", { class: "bar-conf" }, `${it.confidence} confidence`));

    const plot = el("div", { class: "bar-plot" });
    const track = el("div", { class: "bar-track" });
    const bar = el("div", { class: "bar" });
    bar.style.width = "0%";
    track.append(bar);
    const value = el("div", { class: "bar-value" });
    value.append(el("strong", {}, pct), el("span", {}, money));
    if (changeNote(it)) value.append(el("em", { class: "bar-was" }, changeNote(it)));
    plot.append(track, value);

    row.append(label, plot);
    container.append(row);
    requestAnimationFrame(() => (bar.style.width = `${(it.share / max) * 100}%`));

    if (it.drillable) row.addEventListener("click", () => onSelect(it));

    const show = (x, y) => showTooltip(tooltip, it, pct, money, x, y);
    row.addEventListener("mousemove", (e) => show(e.clientX, e.clientY));
    row.addEventListener("mouseleave", () => (tooltip.hidden = true));
    row.addEventListener("focus", () => {
      const r = row.getBoundingClientRect();
      show(r.left + 16, r.bottom);
    });
    row.addEventListener("blur", () => (tooltip.hidden = true));
  }
}

function showTooltip(tooltip, it, pct, money, x, y) {
  tooltip.replaceChildren(
    el("div", { class: "tt-title" }, it.name),
    el("div", { class: "tt-value" }, `${pct} · ${money}${it.confidence ? ` · ${it.confidence} confidence` : ""}${
      changeNote(it) ? ` · ${changeNote(it)}` : ""
    }`),
    el("div", { class: "tt-body" }, it.explanation || "")
  );
  tooltip.hidden = false;
  const pad = 12;
  const { width, height } = tooltip.getBoundingClientRect();
  const left = Math.min(x + pad, window.innerWidth - width - 4);
  const top = y + pad + height > window.innerHeight ? y - height - pad : y + pad;
  tooltip.style.left = `${Math.max(4, left)}px`;
  tooltip.style.top = `${Math.max(4, top)}px`;
}

export function renderTable(tbody, items, currency) {
  tbody.replaceChildren();
  for (const it of items) {
    const tr = el("tr");
    tr.append(
      el("td", {}, it.name),
      el("td", { class: "num" }, changeNote(it) ? `${formatPercent(it.share)} (${changeNote(it)})` : formatPercent(it.share)),
      el("td", { class: "num" }, formatMoney(it.amount, currency)),
      el("td", {}, it.confidence || "")
    );
    const why = el("tr");
    const td = el("td", { colspan: "4", class: "why" }, it.explanation || "");
    why.append(td);
    tbody.append(tr, why);
  }
}
