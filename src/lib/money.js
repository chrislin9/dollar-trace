/**
 * Parse a scraped price string ("$1,299.99", "1.299,99 €", "USD 45") into a number.
 * Returns null when no plausible amount is found.
 */
export function parsePrice(raw) {
  if (raw == null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
  const m = String(raw).match(/\d[\d.,\s  ']*/);
  if (!m) return null;
  let s = m[0].replace(/[\s  ']/g, "").replace(/[.,]+$/, "");
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  if (lastDot !== -1 && lastComma !== -1) {
    // Both present: whichever comes last is the decimal separator.
    const dec = lastDot > lastComma ? "." : ",";
    const thou = dec === "." ? "," : ".";
    s = s.split(thou).join("").replace(dec, ".");
  } else if (lastComma !== -1) {
    // Only commas: decimal if exactly one comma followed by 1-2 digits ("12,5" / "12,50").
    const parts = s.split(",");
    s = parts.length === 2 && parts[1].length <= 2 ? parts.join(".") : parts.join("");
  } else if (lastDot !== -1) {
    // Only dots: "1.299" (thousands) vs "12.99" (decimal).
    const parts = s.split(".");
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) s = parts.join("");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Guess an ISO currency code from a symbol in the scraped price text. */
export function guessCurrency(priceText, explicit) {
  if (explicit && /^[A-Za-z]{3}$/.test(explicit)) return explicit.toUpperCase();
  const t = String(priceText || "");
  if (t.includes("€")) return "EUR";
  if (t.includes("£")) return "GBP";
  if (t.includes("¥")) return "JPY";
  if (t.includes("₹")) return "INR";
  const code = t.match(/\b([A-Z]{3})\b/);
  return code ? code[1] : "USD";
}

/**
 * Format money so that tiny amounts deep in the tree stay readable:
 * $1,234.56 · $12.50 · $0.42 · $0.0031
 */
export function formatMoney(amount, currency = "USD") {
  if (!Number.isFinite(amount)) return "–";
  const abs = Math.abs(amount);
  const opts = { style: "currency", currency };
  if (abs === 0) {
    opts.maximumFractionDigits = 2;
  } else if (abs >= 1_000_000) {
    opts.notation = "compact";
    opts.maximumFractionDigits = 1;
  } else if (abs >= 1) {
    opts.minimumFractionDigits = 2;
    opts.maximumFractionDigits = 2;
  } else {
    opts.maximumSignificantDigits = 2;
  }
  try {
    return new Intl.NumberFormat(undefined, opts).format(amount);
  } catch {
    return new Intl.NumberFormat(undefined, { ...opts, currency: "USD" }).format(amount);
  }
}

export function formatPercent(share) {
  if (!Number.isFinite(share)) return "–";
  if (share > 0 && share < 0.1) return "<0.1%";
  return `${share >= 10 ? Math.round(share) : share.toFixed(1).replace(/\.0$/, "")}%`;
}
