/**
 * Runs INSIDE the shopping page via chrome.scripting.executeScript({ func }).
 * It must be fully self-contained: Chrome serializes the function source, so it
 * cannot reference imports or outer-scope variables.
 *
 * It deliberately returns only product-level fields (no page body text), so
 * personal details visible on the page (name, address, order history) are never
 * sent to Gemini.
 */
export function extractProductInfo() {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const text = (...selectors) => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const t = clean(el && el.textContent);
      if (t) return t;
    }
    return "";
  };
  const meta = (...names) => {
    for (const n of names) {
      const el = document.querySelector(
        `meta[property="${n}"], meta[name="${n}"], meta[itemprop="${n}"]`
      );
      const v = clean(el && el.getAttribute("content"));
      if (v) return v;
    }
    return "";
  };

  // JSON-LD Product data (used by most non-Amazon storefronts).
  let ld = null;
  const findProduct = (node) => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const n of node) {
        const p = findProduct(n);
        if (p) return p;
      }
      return null;
    }
    const type = node["@type"];
    if (type === "Product" || (Array.isArray(type) && type.includes("Product"))) return node;
    return findProduct(node["@graph"]);
  };
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      ld = findProduct(JSON.parse(s.textContent));
      if (ld) break;
    } catch (_) {
      /* malformed JSON-LD is common; ignore */
    }
  }
  const ldOffer = ld && (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers);
  const ldName = (v) => clean(typeof v === "string" ? v : v && v.name);

  const brandRaw = text("#bylineInfo");
  const brand =
    brandRaw.replace(/^Visit the\s+/i, "").replace(/\s+Store$/i, "").replace(/^Brand:\s*/i, "") ||
    ldName(ld && ld.brand);

  return {
    url: location.origin + location.pathname, // query string dropped: it can carry tracking/session ids
    hostname: location.hostname,
    siteName: meta("og:site_name") || location.hostname.replace(/^www\./, ""),
    title:
      text("#productTitle", "#title") ||
      ldName(ld && ld.name) ||
      meta("og:title", "twitter:title") ||
      clean(document.title),
    priceText:
      text(
        "#corePrice_feature_div .a-offscreen",
        "#corePriceDisplay_desktop_feature_div .priceToPay .a-offscreen",
        "#corePriceDisplay_desktop_feature_div .a-offscreen",
        "#apex_desktop .a-offscreen",
        "#price_inside_buybox",
        "#priceblock_ourprice",
        "#priceblock_dealprice"
      ) ||
      clean(ldOffer && String(ldOffer.price ?? ldOffer.lowPrice ?? "")) ||
      meta("product:price:amount", "og:price:amount", "price"),
    currency:
      clean(ldOffer && ldOffer.priceCurrency) ||
      meta("product:price:currency", "og:price:currency", "priceCurrency"),
    seller:
      text(
        "#sellerProfileTriggerId",
        '[offer-display-feature-name="desktop-merchant-info"] .offer-display-feature-text-message',
        "#merchantInfoFeature_feature_div .offer-display-feature-text-message",
        "#merchant-info"
      ) || ldName(ldOffer && ldOffer.seller),
    shipsFrom: text(
      '[offer-display-feature-name="desktop-fulfiller-info"] .offer-display-feature-text-message',
      "#fulfillerInfoFeature_feature_div .offer-display-feature-text-message"
    ),
    brand,
  };
}
