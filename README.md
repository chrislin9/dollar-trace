# Dollar Trace

A Chrome extension that shows where the money from a purchase goes, and lets you drill down
recursively: **purchase → Amazon → Jeff Bezos → philanthropy / Blue Origin / real estate → …**

Each level is a ranked bar chart with the share (%) and the dollar amount of *your* purchase
that flows to each destination. Click any bar to see where that money goes next. The estimates
come from Google's Gemini API (free tier works) and are rough, AI-generated approximations
based on public information.

## Install (unpacked)

1. Get a free Gemini API key at <https://aistudio.google.com/apikey>.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick this folder.
3. (Optional) Pin the extension to the toolbar.

## Use

1. Open a product page (Amazon or any store that publishes standard product metadata).
2. Click the **Dollar Trace** toolbar icon (or press **Alt+Shift+D**). The side panel opens and reads
   the product title, price, seller and brand from the page.
3. Paste your API key and click **Use key**. Leave the model on **Auto** unless you want a specific one (see
   [Choosing a model](#choosing-a-model)).
4. Check or edit the detected details, then click **Trace my money**.
5. Click bars to drill down; use the breadcrumb to go back. Results you've already seen are
   cached in memory, so going back doesn't make another API call.
6. Ask follow-up questions under **Ask about this breakdown**, e.g. "How do we know this company's
   operating costs are typical for its industry?". Gemini says whether a figure comes from the company's
   own filings, from averages of comparable companies, or from inference. If the answer shows a number is
   off, it updates the affected levels (top level and drilled-down levels alike). Amounts below a changed
   bar are recalculated, changed bars show "was X%", and **Undo these updates** reverts the latest update.
   **New conversation** clears the chat but keeps the tree as it is.

If a page can't be read (browser pages, the Web Store, PDFs), type the details in yourself.

## How it works

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: side panel, `activeTab`, `scripting`, `storage` (session only) |
| `src/background.js` | Toolbar click → opens the side panel and reads the page via `activeTab` |
| `src/extract.js` | Function injected into the page: product fields only (Amazon selectors, JSON-LD, OpenGraph) |
| `src/lib/breakdown.js` | Prompts, Gemini JSON response schema, and response normalization |
| `src/lib/gemini.js` | Minimal Gemini REST client (`models.list`, `generateContent` with `responseSchema`); classifies errors (busy, rate limit, no free tier, unavailable) |
| `src/lib/models.js` | Model descriptions, the order **Auto** tries models in, per-session model health, and fallback |
| `src/lib/money.js` | Price parsing and currency formatting |
| `src/lib/tree.js` | The money tree for one trace: stores each level's answer, derives amounts top-down, applies revisions |
| `src/lib/chat.js` | Follow-up questions: tree snapshot with level IDs, chat schema (answer + revisions), history |
| `src/sidepanel/*` | UI: key entry, purchase form, breadcrumb, bar chart, table view, follow-up chat |
| `dev/` | Preview harness with stubbed `chrome.*`/Gemini (`node dev/serve.js` → `localhost:8787/preview`) |

The Gemini REST API keeps no server-side session, so a conversation is continued by resending the last
few questions and answers with each new question, along with a fresh snapshot of every level analyzed so
far. The snapshot and the shopping page data go in an opening reference turn, and the new question is sent
on its own at the end. That way "that website" or "that source" refers to what the last answer cited, not the
store you're shopping on. Each answer lists its **sources**: the specific publication or dataset, where in it to
look, and a link only when Gemini is confident the page exists. Those sources stay in the conversation, so you can
ask follow-ups about them. The tree belongs to the trace: switching models affects later requests, while levels you've already
seen stay as they are. Click **Trace my money** again to start over with the new model.

Run the unit tests with `npm test` (Node 20+, no dependencies).

## Choosing a model

Gemini's model list can't tell the extension which models are overloaded right now, which have no free-tier
quota for your key, or which are closed to new users. It finds out from the error when a request fails, so:

- **Auto (the default)** ranks models for a balance of accuracy and speed: the newest stable **Flash**, then
  **Flash-Lite** (faster, with more free quota), then Flash previews, then **Pro**, then older generations.
  If a model is overloaded (503), rate-limited (429), out of daily quota, not in your free tier, or retired
  (404), Auto moves to the next one, trying at most 3 per request. The line under the dropdown says which
  model answered and what was skipped.
- What it learns lasts for the session: busy and rate-limited models are avoided for about a minute (or for as
  long as Gemini's `retryDelay` says), and models your key can't use are marked in the dropdown and disabled
  until you enter a key again.
- **Picking a model yourself** uses only that model. If it fails, the error says why (for example, "isn't in
  the free tier for your key") and suggests Auto.

| Group in the dropdown | What it means |
|---|---|
| Recommended | Newest stable Flash (balanced), Flash-Lite (fastest), and Pro (most careful, slow, little or no free quota) |
| Preview | Newer models that are often overloaded and can be withdrawn without notice |
| Older | Earlier generations, often unavailable to new API keys |

## API key security

**Short answer: for a personal tool, a user-entered key that is only held in memory is a reasonable
design, and it's safer than the common alternatives.** Here are the details and the remaining risks.

### What the extension does

- The key lives only in a module-scoped JavaScript variable in the side panel. It is **never written** to
  `chrome.storage`, `localStorage`, IndexedDB, or cookies, and never goes to the background worker or the page.
- The input box is cleared right after you submit, so the key doesn't stay in the DOM.
- Closing the side panel (or clicking **Forget key**) discards it. You re-enter it each session.
- The key is sent only to `generativelanguage.googleapis.com` over HTTPS, in the `x-goog-api-key`
  **header** rather than the `?key=` URL parameter, so it doesn't end up in URL logs or error messages.
- The extension's CSP limits network connections to the Gemini host (`connect-src`), so even injected code
  in the panel couldn't send the key anywhere else.
- Shopping pages can't reach it. Content scripts and web pages can't read memory in an extension page,
  and the extension never injects anything into the page except a one-off read-only extractor.

### Remaining risks (what this design does *not* protect against)

1. **Malware on your computer.** Anything that can read Chrome's process memory, take screenshots, or log
   keystrokes can capture the key. No browser-side design fixes that.
2. **Where you copy the key from.** Pasting it puts it on the clipboard. Clipboard-history tools and
   password managers may keep it.
3. **Crash dumps / memory swap.** A key held in memory can land in a crash report or swap file. Low risk.
4. **Free-tier data use.** On Gemini's free tier, Google may use your prompts to improve its products.
   The extension sends only the product title, site, seller, brand, price, and URL path (query strings
   removed), plus any follow-up questions you type. It never sends page text, your name, or your address, but it
   does reveal what you're shopping for. Don't type anything into the follow-up box you wouldn't want Google to see.
5. **Prompt injection from the shopping page.** A malicious listing could put text in its title that
   tries to steer the model. The page data is fenced and marked as untrusted in the prompt, and all
   model output is rendered with `textContent` (never `innerHTML`), so the worst case is a misleading
   chart, not code running in the extension.

### Recommendations

- Create a **dedicated key** for this extension in AI Studio / Google Cloud, restricted to the
  *Generative Language API*, so a leak can't be used against other Google APIs.
- Stay on the free tier (no billing account on that project) so a leaked key can't cost you money.
- Rotate the key if you ever suspect it leaked.
- Never bundle a key into the extension's code if you publish it. Anyone can unzip a Chrome extension.
  The user-supplied key approach used here is the right one.

If re-entering the key every session gets tedious, a middle ground is `chrome.storage.session`. It stays
in memory only (never on disk) and survives closing the panel until the browser quits, but it is
technically "stored" by the extension, so this project doesn't use it for the key.

## Permissions, and why

- `activeTab` + `scripting`: read the product **only on the tab where you clicked the icon**, without
  needing access to every website.
- `sidePanel`: the UI. A side panel stays open while you browse; a popup would close (and lose the
  in-memory key) every time you clicked the page.
- `storage`: used **only** for `chrome.storage.session` (in-memory) to hand the scanned product info from the
  background worker to the panel. The key is never stored.
- Host `generativelanguage.googleapis.com`: the Gemini API.

## Caveats

These are illustrative estimates, not accounting. Company-level splits rest on public filings and are
roughly right. Splits for individuals ("where Jeff Bezos's money goes") come from public reporting and
inference, and the model is told to mark them as low confidence. Each bar shows a confidence label, and the
table view includes the model's reasoning for every item.

To keep levels consistent, each recipient is counted only once along the path you've drilled into. When you drill
into a bar, the other bars next to it are sent to the model as "already accounted for". If the model still lists one
of them again (for example, a founder showing up both beside "operating costs" and inside it), that amount is moved
into "Other / unattributed" with a note, so it isn't counted twice.
