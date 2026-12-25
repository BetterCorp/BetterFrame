import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { Fields } from "../server/src/plugins/service-betterportal-frame/bp-routes/layouts/[id]/cells/_renderer.bootstrap5/GET.tsx";
import { RequestSchema } from "../server/src/plugins/service-betterportal-frame/bp-routes/layouts/[id]/cells/[cellId]/PUT.ts";

const htmx = await readFile(new URL("../server/src/web-static/htmx.min.js", import.meta.url), "utf8");
const baseCell = { id: "existing-cell", row: 0, col: 0, row_span: 1, col_span: 1, entity_id: "", fit: "cover", stream_selector: "auto" };
let cell = { ...baseCell };
const entities = [{ id: "entity-choice", name: "Camera & content" }];
const browser = await chromium.launch({ headless: true,
  ...(process.env.BF_CHROMIUM_PATH ? { executablePath: process.env.BF_CHROMIUM_PATH } : {}),
});
try {
  const page = await browser.newPage();
  await page.route("http://frame.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body:
      '<!doctype html><form hx-put="/save" hx-swap="none">' + String(Fields({ cell, entities })) +
      '<button type="submit">Save</button></form><script src="/htmx.js"></script>' });
    if (path === "/htmx.js") return route.fulfill({ contentType: "text/javascript", body: htmx });
    if (path === "/save") return route.fulfill({ status: 200, body: "" });
    return route.abort();
  });
  async function load() {
    await page.goto("http://frame.test/");
    await page.waitForFunction(() => window.htmx);
    await page.evaluate(() => window.htmx.process(document.body));
  }
  async function submit() {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/save")),
      page.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(response.request().method(), "PUT");
    const body = Object.fromEntries(new URLSearchParams(response.request().postData()));
    return { body, parsed: RequestSchema.parse(body) };
  }
  await load();
  assert.equal(await page.locator('[name="entity_id"]').inputValue(), "Keep current content");
  await page.locator('[name="row"]').fill("2");
  const kept = await submit();
  assert.equal(kept.parsed.row, 2);
  assert.equal(Object.hasOwn(kept.body, "entity_id"), false, "HTMX omits the disabled current-content choice");
  assert.equal(kept.parsed.entity_id, undefined, "position-only save preserves legacy direct content");
  await page.locator('[name="entity_id"]').selectOption("");
  assert.equal((await submit()).parsed.entity_id, "", "explicit Empty clears content");
  await page.locator('[name="entity_id"]').selectOption("entity-choice");
  assert.equal((await submit()).parsed.entity_id, "entity-choice");
  cell = { ...baseCell, entity_id: "entity-choice" };
  await load();
  assert.equal((await submit()).parsed.entity_id, "entity-choice", "linked content stays selected");
  cell = { ...baseCell, entity_id: "missing-choice" };
  await load();
  assert.equal((await submit()).parsed.entity_id, undefined, "an unavailable current choice never silently becomes Empty");
  cell = { ...baseCell, id: "" };
  await load();
  assert.equal((await submit()).parsed.entity_id, "", "new cells retain the explicit empty default");
  console.log("BP cell editor: actual HTMX preserves unassigned current content, explicit clear, entity selection and new-cell defaults.");
} finally { await browser.close(); }
