// Dev-only: stubs chrome.* and the Gemini API so the side panel can be previewed in a normal tab.
(() => {
  const captured = {
    tabId: 1,
    capturedAt: Date.now(),
    info: {
      url: "https://www.amazon.com/dp/B0EXAMPLE",
      hostname: "www.amazon.com",
      siteName: "Amazon.com",
      title: "Soundcore Wireless Earbuds, Bluetooth 5.3, 40H Playtime",
      priceText: "$49.99",
      currency: "",
      seller: "AnkerDirect",
      shipsFrom: "Amazon",
      brand: "Soundcore",
    },
  };
  window.chrome = {
    storage: { session: { get: async () => ({ capturedPage: captured }), onChanged: { addListener() {} } } },
    tabs: { query: async () => [{ id: 1 }] },
    scripting: { executeScript: async () => [{ result: captured.info }] },
  };
  const responses = {
    root: {
      summary: "AnkerDirect is a third-party seller using Fulfillment by Amazon, so Amazon keeps referral, fulfillment and ad fees.",
      items: [
        { name: "AnkerDirect (Anker Innovations)", share: 52, explanation: "Seller revenue after Amazon fees, covering manufacturing, R&D and profit.", confidence: "medium" },
        { name: "Amazon", share: 34, explanation: "15% referral fee, ~$5 FBA fulfillment fee and typical sponsored-ad spend.", confidence: "medium" },
        { name: "Payment processors & card networks", share: 2.5, explanation: "Interchange paid by Amazon, passed through in fees.", confidence: "low" },
        { name: "Shipping carriers (UPS, USPS)", share: 4, explanation: "Inbound freight to Amazon warehouses paid by the seller.", confidence: "low" },
        { name: "Contract manufacturers (China)", share: 6, explanation: "Portion of cost of goods paid directly by the seller per unit.", confidence: "low" },
      ],
      caveat: "Advertising spend varies widely by product.",
    },
    amazon: {
      summary: "Based on Amazon's FY2024 10-K: most revenue funds fulfillment, technology & infrastructure, and staff.",
      items: [
        { name: "Amazon employees (wages & benefits)", share: 24, explanation: "~1.5M employees; compensation spread across fulfillment and tech.", confidence: "medium" },
        { name: "Data-center suppliers (power, servers, chips)", share: 18, explanation: "Technology & infrastructure spend, much of it AWS capex.", confidence: "medium" },
        { name: "Delivery contractors & carriers", share: 17, explanation: "Shipping costs incl. Delivery Service Partners.", confidence: "medium" },
        { name: "Advertising & marketing vendors", share: 7, explanation: "Marketing expense per 10-K.", confidence: "high" },
        { name: "Governments (taxes)", share: 3, explanation: "Income and other taxes.", confidence: "medium" },
        { name: "Shareholders (retained profit)", share: 9, explanation: "Net income, retained; no dividend.", confidence: "high" },
        { name: "Jeff Bezos", share: 0.8, explanation: "~9% stake in the ~9% net margin; accrues as share value.", confidence: "medium" },
      ],
    },
  };
  // Follow-up questions: questions mentioning "fee" revise the top level (L0); others just answer.
  const chatReply = (question) => {
    if (!/fee/i.test(question)) {
      return {
        answer:
          "Amazon's split comes from its FY2024 10-K segment data (company-specific). The employee share is inferred from reported headcount and average pay, so treat it as an estimate.",
        sources: [
          {
            name: "Amazon.com, Inc. Form 10-K for fiscal 2024 (SEC EDGAR)",
            url: "https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=0001018724&type=10-K",
            where: "Item 8, Note 10 (Segment Information) for segment revenue and operating expenses.",
          },
          { name: "Amazon 2024 Sustainability Report", url: "", where: "Workforce section, for headcount by region." },
        ],
        revisions: [],
      };
    }
    return {
      answer:
        "Amazon's published FBA fee for a small standard item is about $3.50, lower than the ~$5 assumed earlier, so Amazon's share is closer to 30%. I updated the top level.",
      sources: [{ name: "Amazon Seller Central: FBA fulfillment fee rate card", url: "", where: "Search 'FBA fulfillment fees' in Seller Central help; see the small standard-size table." }],
      revisions: [
        {
          level: "L0",
          reason: "FBA fee for this size tier is ~$3.50, not ~$5.",
          items: [
            { ...responses.root.items[0], share: 56 },
            { ...responses.root.items[1], share: 30, explanation: "15% referral fee, ~$3.50 FBA fee and typical sponsored-ad spend." },
            ...responses.root.items.slice(2),
          ],
        },
      ],
    };
  };
  // Model availability, to exercise Auto: 2.5 Flash is overloaded for its first request,
  // 2.5 Pro has no free tier, and 2.0 Flash is closed to new users.
  let flashCalls = 0;
  const modelError = (model) => {
    if (model === "gemini-2.5-flash" && flashCalls++ === 0) return [503, { message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" }];
    if (model === "gemini-2.5-pro") return [429, { message: "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro" }];
    if (model === "gemini-2.0-flash") return [404, { message: "This model models/gemini-2.0-flash is no longer available to new users." }];
    return null;
  };
  const MODELS = [
    ["gemini-2.5-flash", "Gemini 2.5 Flash"],
    ["gemini-2.5-pro", "Gemini 2.5 Pro"],
    ["gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite"],
    ["gemini-3-flash-preview", "Gemini 3 Flash Preview"],
    ["gemini-2.0-flash", "Gemini 2.0 Flash"],
  ];
  window.fetch = async (url, init) => {
    await new Promise((r) => setTimeout(r, 400));
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (String(url).includes("/models?")) {
      return ok({ models: MODELS.map(([n, displayName]) => ({ name: `models/${n}`, displayName, supportedGenerationMethods: ["generateContent"] })) });
    }
    const model = decodeURIComponent(String(url).match(/models\/([^:]+):/)[1]);
    const failure = modelError(model);
    if (failure) return { ok: false, status: failure[0], json: async () => ({ error: failure[1] }) };
    const contents = JSON.parse(init.body).contents;
    const prompt = contents.at(-1).parts[0].text;
    let body;
    if (contents[0].parts[0].text.includes("<breakdown_tree>")) body = chatReply(prompt);
    else body = prompt.includes("FIRST-LEVEL") ? responses.root : responses.amazon;
    return ok({ candidates: [{ content: { parts: [{ text: JSON.stringify(body) }] } }] });
  };
})();
