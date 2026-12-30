import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ACCOUNT_FREE_INTAKE_PATH, computePageId } from "../components/suggestCorrectionConfig"
import {
  buildCorrectionIntent,
  idempotencyKeyFromBytes,
  submitCorrectionIntent,
} from "../components/suggestCorrectionClient"
import { buildSuggestionIntent, submitSuggestionIntent } from "../components/suggestModeClient"

const intent = buildCorrectionIntent({
  bindingDigest: "sha-256=:dnsUaEW9sPCjZ7UCItxthnrYHexoGDDHGauNk5ois8w=:",
  pageId: computePageId({
    repository: "https://forge.example:8443/owner/wiki.git",
    revision: "1111111111111111111111111111111111111111",
    path: "docs/first.md",
  }),
  quote: "SMS codes are phishing-resistant.",
  prefix: "Second factor notes: ",
  suffix: " Use security keys instead.",
  replacement: "SMS codes are not phishing-resistant.",
  rationale: "Correct the phishing-resistance claim.",
  evidenceText: "",
  idempotencyKey: idempotencyKeyFromBytes(new Uint8Array(32).fill(7)),
})

const action = `https://intake.example:8443${ACCOUNT_FREE_INTAKE_PATH}`

const validIntakeReceipt = {
  receipt: {
    queueId: "Q-11111111-1111-4111-8111-111111111111",
    state: "pending-review",
    proposalDigest: "sha-256=:dnsUaEW9sPCjZ7UCItxthnrYHexoGDDHGauNk5ois8w=:",
    receivedAt: "2026-12-29T12:00:00Z",
    expiresAt: "2027-01-12T12:00:00Z",
  },
}

test("submitCorrectionIntent rejects non-JSON and error-body HTTP 200/202 responses instead of reporting success", async () => {
  const htmlCaptivePortal = await submitCorrectionIntent(action, intent, (async () =>
    new Response("<!doctype html><html><body>Please sign in to Wi-Fi</body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })) as typeof fetch)

  const malformedJson = await submitCorrectionIntent(action, intent, (async () =>
    new Response("{not-valid-json", {
      status: 202,
      headers: { "content-type": "application/json" },
    })) as typeof fetch)

  const jsonErrorWith200 = await submitCorrectionIntent(action, intent, (async () =>
    new Response(JSON.stringify({ error: { code: "blocked", message: "rejected by proxy" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch)

  expect({
    htmlCaptivePortal: htmlCaptivePortal.accepted,
    malformedJson: malformedJson.accepted,
    jsonErrorWith200: jsonErrorWith200.accepted,
  }).toEqual({
    htmlCaptivePortal: false,
    malformedJson: false,
    jsonErrorWith200: false,
  })
  expect(htmlCaptivePortal.message).toContain("not confirmed")
  expect(htmlCaptivePortal.message).toContain("send it again")
  expect(jsonErrorWith200.message).not.toContain("rejected by proxy")
})

test("only a complete intake receipt counts as sent on HTTP 200 and 202, for both v1 and v2", async () => {
  const badBodies = [
    {},
    { ok: true },
    { status: "pending-review", queueId: validIntakeReceipt.receipt.queueId },
    { receipt: {} },
    { receipt: { queueId: validIntakeReceipt.receipt.queueId } },
    { receipt: { ...validIntakeReceipt.receipt, state: "rejected" } },
    { receipt: { ...validIntakeReceipt.receipt, queueId: "not-a-queue-id" } },
    { receipt: { ...validIntakeReceipt.receipt, proposalDigest: "md5:1234" } },
    { receipt: { ...validIntakeReceipt.receipt, expiresAt: "2026-12-29T12:00:00Z" } },
    { receipt: validIntakeReceipt.receipt, error: { code: "proxy" } },
  ]
  for (const status of [200, 202]) {
    for (const body of badBodies) {
      const result = await submitCorrectionIntent(action, intent, (async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        })) as typeof fetch)
      expect(result.accepted).toBe(false)
      expect(result.replayed).toBe(false)
    }
  }

  const first = await submitCorrectionIntent(action, intent, (async () =>
    new Response(JSON.stringify(validIntakeReceipt), {
      status: 202,
      headers: { "content-type": "application/json" },
    })) as typeof fetch)
  expect(first.accepted).toBe(true)
  expect(first.replayed).toBe(false)
  expect(first.message).toContain(validIntakeReceipt.receipt.queueId)

  const replay = await submitCorrectionIntent(action, intent, (async () =>
    new Response(JSON.stringify(validIntakeReceipt), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch)
  expect(replay.accepted).toBe(true)
  expect(replay.replayed).toBe(true)
  expect(replay.message).toContain(validIntakeReceipt.receipt.queueId)

  const v2Intent = buildSuggestionIntent({
    bindingDigest: intent.bindingDigest,
    pageId: intent.pageId,
    operations: [{ operationId: "edit-1", start: 0, end: 3, expected: "SMS", replacement: "Text" }],
    rationale: "Clarify phrasing.",
    evidenceText: "",
    idempotencyKey: intent.idempotencyKey,
  })
  const v2Captive = await submitSuggestionIntent("https://intake.example:8443/v2/suggestions", v2Intent, (async () =>
    new Response("<html>Wi-Fi login</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch)
  expect(v2Captive.accepted).toBe(false)
})

async function loadChromium() {
  const local = path.resolve(import.meta.dir, "../../../docs/node_modules/playwright/index.mjs")
  if (existsSync(local)) return (await import(pathToFileURL(local).href)).chromium
  const commonGit = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim()
  const shared = path.resolve(commonGit, "../docs/node_modules/playwright/index.mjs")
  return (await import(pathToFileURL(shared).href)).chromium
}

test.skipIf(process.env.CYBERBASER_SITE_EDIT_BROWSER !== "1")(
  "in Chromium, a captive portal 200 HTML response keeps the draft and retry key so resending deduplicates",
  async () => {
    const chromium = await loadChromium()
    const bundle = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../components/scripts/suggest-correction.inline.ts")],
      target: "browser",
    })
    expect(bundle.success).toBe(true)
    const scriptCode = await bundle.outputs[0].text()

    const receivedKeys: string[] = []
    const queuedKeys = new Set<string>()
    let interceptCount = 0

    const intakeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const origin = request.headers.get("origin") ?? "*"
        const corsHeaders = {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type",
          vary: "Origin",
        }
        if (request.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders })
        }
        const parsed = await request.json() as { idempotencyKey: string }
        receivedKeys.push(parsed.idempotencyKey)
        const alreadyQueued = queuedKeys.has(parsed.idempotencyKey)
        queuedKeys.add(parsed.idempotencyKey)
        interceptCount += 1
        if (interceptCount === 1) {
          // Simulate a Wi-Fi captive portal replacing the first response with HTTP 200 HTML.
          return new Response("<!doctype html><html><body>Please sign in to Wi-Fi</body></html>", {
            status: 200,
            headers: { ...corsHeaders, "content-type": "text/html; charset=utf-8" },
          })
        }
        return new Response(JSON.stringify(validIntakeReceipt), {
          status: alreadyQueued ? 200 : 202,
          headers: { ...corsHeaders, "content-type": "application/json" },
        })
      },
    })

    const pageServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/suggest.js") {
          return new Response(scriptCode, { headers: { "content-type": "text/javascript" } })
        }
        return new Response(`<!doctype html><html><body>
          <article class="popover-hint"><p id="target">SMS codes are phishing-resistant.</p></article>
          <section class="suggest-correction">
            <button type="button" class="suggest-correction-entry">Suggest an edit</button>
            <p class="suggest-correction-hint" hidden></p>
            <form class="suggest-correction-form" hidden
              data-action="http://127.0.0.1:${intakeServer.port}/v1/corrections"
              data-binding-digest="${intent.bindingDigest}"
              data-page-id="${intent.pageId}">
              <textarea name="edited"></textarea>
              <input name="rationale" />
              <input name="evidence" />
              <p class="suggest-correction-status"></p>
              <button type="submit">Send suggestion</button>
              <button type="button" class="suggest-correction-cancel">Cancel</button>
            </form>
          </section>
          <script>window.addCleanup = () => {};</script>
          <script type="module" src="/suggest.js"></script>
        </body></html>`, { headers: { "content-type": "text/html" } })
      },
    })

    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      await page.goto(`http://127.0.0.1:${pageServer.port}/`)
      await page.evaluate(() => document.dispatchEvent(new CustomEvent("nav")))
      await page.locator("#target").hover()
      await page.locator(".suggest-edit-pencil").click()
      await page.locator("textarea[name='edited']").fill("SMS codes are not phishing-resistant.")
      await page.locator("button[type='submit']").click()

      await page.waitForFunction(() => document.querySelector(".suggest-correction-status")?.getAttribute("data-state") === "error")
      const afterPortal = await page.evaluate(() => ({
        hidden: (document.querySelector("form.suggest-correction-form") as HTMLFormElement).hidden,
        draft: (document.querySelector("textarea[name='edited']") as HTMLTextAreaElement).value,
        status: document.querySelector(".suggest-correction-status")?.textContent ?? "",
        retryKeys: Object.keys(sessionStorage),
      }))
      expect(afterPortal.hidden).toBe(false)
      expect(afterPortal.draft).toBe("SMS codes are not phishing-resistant.")
      expect(afterPortal.status).toContain("not confirmed")
      expect(afterPortal.retryKeys.length).toBe(1)

      // Retry without changing the draft: must send the exact same idempotencyKey and succeed as a replay (1 queued entry).
      await page.locator("button[type='submit']").click()
      await page.waitForSelector(".suggest-edit-receipt")
      const receiptText = await page.locator(".suggest-edit-receipt").textContent()
      expect(receiptText).toContain("already sent for review")
      expect(receiptText).toContain(validIntakeReceipt.receipt.queueId)
      expect(receivedKeys).toHaveLength(2)
      expect(receivedKeys[1]).toBe(receivedKeys[0])
      expect(queuedKeys.size).toBe(1)
    } finally {
      await browser.close()
      intakeServer.stop(true)
      pageServer.stop(true)
    }
  },
  30_000,
)
