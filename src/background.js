import { extractProductInfo } from "./extract.js";

// We handle the toolbar click ourselves (instead of openPanelOnActionClick) because
// a real action click is what grants the `activeTab` permission, which lets us read
// the product off the current page without requesting access to every website.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener((tab) => {
  // sidePanel.open() must be called synchronously inside the user gesture,
  // before any await, or Chrome rejects it.
  chrome.sidePanel.open({ windowId: tab.windowId }).catch((e) => console.warn("sidePanel.open:", e));
  capturePage(tab);
});

async function capturePage(tab) {
  let record;
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractProductInfo,
    });
    record = { tabId: tab.id, info: result?.result ?? null, capturedAt: Date.now() };
  } catch (e) {
    // chrome://, the Web Store, PDFs, etc. cannot be scripted.
    record = { tabId: tab.id, info: null, error: String(e?.message || e), capturedAt: Date.now() };
  }
  // storage.session lives in memory only and is readable only by extension pages,
  // not by content scripts. Only product info goes here - never the API key.
  await chrome.storage.session.set({ capturedPage: record });
}
