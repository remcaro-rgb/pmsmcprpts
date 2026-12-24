import { expect, test, type Page } from "@playwright/test";
import { CHAT_LIMIT } from "../playwright.config";

/** Opens the site and waits until it's interactive (the key figures load after hydration). */
async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("kpis")).toBeVisible();
}

test("answers a starter question with the query, results and a streamed answer", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /occupancy, ADR and RevPAR/ }).click();

  const answer = page.getByTestId("assistant-message");
  // The steps are folded under "How I worked it out"; each is a card with the row count, and
  // expanding it shows the inputs and the result table.
  await expect(answer.getByTestId("how")).toContainText("How I worked it out · 1 step");
  await answer.getByTestId("how").locator("summary").first().click();
  const card = answer.locator("details details", { hasText: "Fetched KPIs" });
  await expect(card).toContainText("3 rows");
  await card.locator("summary").click();
  await expect(card).toContainText("2026-07-01");
  await expect(card.locator("tbody tr")).toHaveCount(3);
  await expect(card.locator("thead")).toContainText("occupancy");

  // Markdown answer rendered as a table, then the usage footer once done.
  await expect(answer.locator(".markdown table tbody tr")).toHaveCount(3);
  await expect(answer).toContainText("tokens in");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  // The table sits in a box the keyboard can reach (to scroll a wide one), the answer says which
  // hotel and period it was asked for, and screen readers hear that it's ready.
  await expect(answer.getByRole("region", { name: "Table" })).toHaveAttribute("tabindex", "0");
  await expect(answer.getByTestId("asked-for")).toHaveText("Tagus Riverside Hotel · This month");
  await expect(page.getByTestId("announcement")).toHaveText("Answer ready");
  await expect(page.getByTestId("ai-disclosure")).toContainText("AI-generated");
  await expect(page.getByRole("main")).toHaveCount(1);
});

test("follow-up questions continue the conversation and show SQL", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy?");
  await box.press("Enter");
  await expect(page.getByTestId("assistant-message").first()).toContainText("tokens in");

  await box.fill("Which channels cancel most?");
  await box.press("Enter");
  const second = page.getByTestId("assistant-message").nth(1);
  await second.getByTestId("how").locator("summary").first().click();
  const card = second.locator("details details", { hasText: "Ran a SQL query" });
  await card.locator("summary").click();
  await expect(card.locator("pre")).toContainText("FROM v_channel_mix");
  await expect(card).toContainText("7 rows");
  await expect(second).toContainText("tokens in");

  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByText("What would you like to know?")).toBeVisible();
});

test("answers end with actions and follow-up questions", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy for the actions test?");
  await box.press("Enter");
  const answer = page.getByTestId("assistant-message");
  const actions = answer.getByTestId("answer-actions");
  await expect(actions).toBeVisible();
  // No dataset ids or raw suggestion block in the visible answer.
  await expect(answer.locator(".markdown")).not.toContainText("suggestions");

  await actions.getByRole("button", { name: "Copy" }).click();
  await expect(actions.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("Here is what the database shows");

  const saved = page.waitForResponse((r) => r.url().endsWith("/api/feedback") && r.status() === 204);
  await actions.getByRole("button", { name: "Useful", exact: true }).click();
  await saved;
  await page.reload();
  await expect(page.getByTestId("answer-actions").getByRole("button", { name: "Useful", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  // A follow-up question asks the next one.
  await page.getByTestId("suggestions").getByRole("button", { name: /Which booking channels/ }).click();
  await expect(page.getByTestId("assistant-message").nth(1)).toContainText("Ran a SQL query");
  // Only the last answer offers follow-ups.
  await expect(page.getByTestId("suggestions")).toHaveCount(1);
});

test("an answer saves as a report that runs again from the sidebar", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy for the saved test?");
  await box.press("Enter");
  await page.getByTestId("answer-actions").getByRole("button", { name: "Save as report" }).click();
  const dialog = page.getByRole("dialog", { name: "Save as report" });
  await expect(dialog).toContainText("How is occupancy for the saved test?");
  // Without SMTP it can't be emailed: the choices aren't offered, and it says why.
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog).toContainText("Email delivery isn't set up yet");
  // The keyboard stays inside the window; Escape closes it and goes back to the button.
  await expect(dialog.getByLabel("Name")).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("answer-actions").getByRole("button", { name: "Save as report" })).toBeFocused();
  await page.getByTestId("answer-actions").getByRole("button", { name: "Save as report" }).click();
  await dialog.getByLabel("Name").fill("Saved test");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);

  const reports = page.getByTestId("reports");
  await expect(reports.getByRole("button", { name: "Run “Saved test”" })).toBeVisible();
  await page.getByRole("button", { name: "New chat" }).click();
  await reports.getByRole("button", { name: "Run “Saved test”" }).click();
  // A fresh conversation with the saved question.
  await expect(page.getByTestId("assistant-message")).toHaveCount(1);
  await expect(page.getByTestId("assistant-message")).toContainText("Here is what the database shows");
  await expect(page.locator("main, .flex-1").getByText("How is occupancy for the saved test?", { exact: true }).first()).toBeVisible();

  // Renamed, then deleted.
  await reports.getByRole("button", { name: "Edit “Saved test”" }).click();
  await page.getByRole("dialog").getByLabel("Name").fill("Saved test, renamed");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(reports.getByRole("button", { name: "Run “Saved test, renamed”" })).toBeVisible();
  await reports.getByRole("button", { name: "Delete “Saved test, renamed”" }).click();
  // Cancel keeps it; Delete removes it.
  const confirm = page.getByRole("dialog", { name: "Delete the report “Saved test, renamed”?" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(reports.getByRole("button", { name: "Run “Saved test, renamed”" })).toBeVisible();
  await reports.getByRole("button", { name: "Delete “Saved test, renamed”" }).click();
  await confirm.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByTestId("reports")).toHaveCount(0);
});

test("the home screen shows the key figures, recommendations and questions", async ({ page }) => {
  await open(page);
  // Key figures for the picked hotel; picking another one is remembered.
  const kpis = page.getByTestId("kpis");
  await expect(kpis.getByRole("listitem")).toHaveCount(7);
  await expect(kpis).toContainText("Occupancy today");
  await expect(kpis).toContainText("Gross Revenue");
  await expect(kpis).toContainText(/€\d/);
  await expect(page.getByTestId("data-freshness")).toContainText("Sample data");
  await page.getByLabel("Hotel", { exact: true }).selectOption("OPO");
  await expect(page.getByLabel("Message")).toHaveAttribute("placeholder", /Douro Plaza Hotel/);
  await page.reload();
  await expect(page.getByLabel("Hotel", { exact: true })).toHaveValue("OPO");
  await page.getByLabel("Hotel", { exact: true }).selectOption("LIS");

  // Recommendations: marked done and voted on, and still so after a reload.
  const section = page.getByTestId("recommendations");
  await expect(section.getByRole("heading", { name: "Today's recommendations", exact: true })).toBeVisible();
  const first = section.getByRole("listitem").first();
  await expect(first).toContainText("Cut OTA cancellations");
  await expect(first).toContainText("€18,400 at risk");
  await expect(section.getByRole("listitem")).toHaveCount(3);
  const saved = () => page.waitForResponse((r) => r.url().endsWith("/api/feedback") && r.status() === 204);
  await Promise.all([saved(), first.getByRole("button", { name: "Mark done" }).click()]);
  // The thumbs come out when asked for, and stay out once used.
  await expect(first.getByRole("button", { name: "Useful", exact: true })).toHaveCount(0);
  await first.getByRole("button", { name: "Rate this recommendation" }).click();
  await Promise.all([saved(), first.getByRole("button", { name: "Useful", exact: true }).click()]);
  await expect(first.getByRole("button", { name: "Useful", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page.getByTestId("recommendations").getByRole("listitem").first().getByRole("button", { name: "Done", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  // Questions grouped by topic.
  const questions = page.getByRole("region", { name: "What would you like to know?" });
  await expect(questions.getByRole("button", { name: /occupancy, ADR and RevPAR/ })).toHaveCount(1);
  // Three to start from; "More questions" shows them all.
  await expect(questions.getByRole("button", { name: /Douro|Tagus|Hotel/ }).filter({ hasText: "?" })).toHaveCount(3);
  await questions.getByRole("button", { name: "More questions" }).click();
  await expect(questions.getByRole("button", { name: /to Excel/ })).toBeVisible();
  await questions.getByRole("button", { name: "Charts & documents", exact: true }).click();
  await expect(questions.getByRole("button", { name: "Charts & documents", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(questions.getByRole("button", { name: /to Excel/ })).toBeVisible();
  await expect(questions.getByRole("button", { name: /occupancy, ADR and RevPAR/ })).toHaveCount(0);

  // A recommendation opens its analysis.
  await page.getByTestId("recommendations").getByRole("button", { name: "See the analysis" }).first().click();
  await expect(page.getByText("Which booking channels have the highest cancellation rates this year?").last()).toBeVisible();
  await expect(page.getByTestId("assistant-message")).toContainText("Ran a SQL query");
});

test("the period picker changes the key figures and is remembered", async ({ page }) => {
  await open(page);
  const kpis = page.getByTestId("kpis");
  await expect(kpis).toContainText("ADR · this month");
  const picker = page.getByLabel("Period", { exact: true }).filter({ visible: true });
  await picker.selectOption("ytd");
  await expect(kpis).toContainText("ADR · this year");
  await expect(kpis).toContainText("Room revenue · this year");
  await expect(kpis).toContainText("Gross Revenue · this year");
  await page.reload();
  await expect(page.getByTestId("kpis")).toContainText("ADR · this year");
  await page.getByLabel("Period", { exact: true }).filter({ visible: true }).selectOption("mtd");
  await expect(page.getByTestId("kpis")).toContainText("ADR · this month");
});

test("the bell lists the hotel's alerts", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: /^Alerts/ }).click();
  const list = page.getByTestId("alerts");
  await expect(list).toContainText("Alerts · Tagus Riverside Hotel");
  await expect(page.getByTestId("alerts-badge")).toHaveCount(0); // seen once opened
  const first = list.getByRole("button").first();
  if (await first.count()) {
    await first.click();
    await expect(page.getByTestId("assistant-message")).toBeVisible();
  } else {
    await expect(list).toContainText("No alerts today");
  }
});

test("on the next visit the key figures and recommendations show while fresh ones load", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("recommendations").getByRole("listitem").first()).toBeVisible();
  // Make both requests slow: what was seen last shows at once anyway.
  await page.route(/\/api\/(overview|recommendations)/, async (route) => {
    await new Promise((r) => setTimeout(r, 4000));
    await route.continue();
  });
  await page.reload();
  await expect(page.getByTestId("kpis")).toBeVisible({ timeout: 1500 });
  await expect(page.getByTestId("recommendations").getByRole("listitem").first()).toBeVisible({ timeout: 1500 });
});

test("with many hotels the header's list has a search box", async ({ page }) => {
  // The sample data has three hotels: stand in for a group with twelve.
  await page.route("**/api/overview*", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const more = Array.from({ length: 9 }, (_, i) => ({ ...body.hotels[0], hotel_code: `X${i}`, name: `Group Hotel ${i + 1}` }));
    await route.fulfill({ response: res, json: { ...body, hotels: [...body.hotels, ...more] } });
  });
  await open(page);
  const picker = page.getByRole("button", { name: /^Hotel: / });
  await picker.click();
  const search = page.getByRole("combobox", { name: "Search hotels" });
  await expect(search).toBeFocused();
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(12);
  await search.fill("group hotel 7");
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(1);
  await search.press("Enter");
  await expect(picker).toHaveAccessibleName("Hotel: Group Hotel 7");
  await expect(picker).toBeFocused();
  await expect(page.getByLabel("Message")).toHaveAttribute("placeholder", /Group Hotel 7/);
  // Escape closes it without changing the hotel.
  await picker.click();
  await search.press("ArrowDown");
  await search.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(picker).toHaveAccessibleName("Hotel: Group Hotel 7");
});

test("on phones the alerts fit on screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await page.getByRole("button", { name: /^Alerts/ }).click();
  const box = await page.getByTestId("alerts").boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

/** A stand-in for the browser's speech recognition, set up before the page loads. "safari" hears a
 * phrase and then never reports the end (what Safari on iPhone does); "webview" refuses at once
 * (Chrome, Firefox and Edge on iPhone). */
async function fakeSpeech(page: Page, mode: "safari" | "webview") {
  await page.addInitScript((mode) => {
    const w = window as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    w.__speechSessions = 0;
    w.SpeechRecognition = w.webkitSpeechRecognition = class {
      lang = "";
      interimResults = false;
      continuous = true;
      maxAlternatives = 1;
      onstart: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      onaudiostart: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      onresult: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      onerror: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      onend: any = null; // eslint-disable-line @typescript-eslint/no-explicit-any
      start() {
        const n = ++w.__speechSessions;
        if (mode === "webview") {
          setTimeout(() => {
            this.onerror?.({ error: "service-not-allowed" });
            this.onend?.();
          }, 30);
          return;
        }
        setTimeout(() => this.onresult?.({ results: [Object.assign([{ transcript: `phrase ${n}` }], { isFinal: false })] }), 150);
      }
      stop() {}
      abort() {}
    };
  }, mode);
}

test("dictation works again after Safari loses track of the first phrase", async ({ page }) => {
  await fakeSpeech(page, "safari");
  await open(page);
  const mic = page.getByRole("button", { name: "Dictate" });
  const box = page.getByLabel("Message");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  await expect(box).toHaveValue("phrase 1");
  // The browser never says it's done: after a pause the button is free again anyway.
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();

  await mic.click();
  await expect(box).toHaveValue("phrase 2");
  // Tapping again stops it at once and keeps the words.
  await mic.click();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(box).toHaveValue("phrase 2");
});

test("where the browser won't dictate, the keyboard's microphone is suggested", async ({ page }) => {
  await fakeSpeech(page, "webview");
  await open(page);
  const mic = page.getByRole("button", { name: "Dictate" });
  await mic.click();
  await expect(page.getByText("This browser can't dictate here. Tap the message box and use the microphone on the keyboard.")).toBeVisible();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  // Remembered: the next tap opens the keyboard instead of trying again.
  await mic.click();
  await expect(page.getByLabel("Message")).toBeFocused();
  await expect(page.getByText("To dictate, use the microphone on the keyboard.")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __speechSessions: number }).__speechSessions)).toBe(1);
});

test("installs as an app on the iPhone home screen", async ({ page, request }) => {
  await open(page);
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", /\/apple-icon\.png/);
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", "goliatt");
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute("content", /viewport-fit=cover/);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#ffffff");
  await expect(page.locator('meta[name="format-detection"]').first()).toHaveAttribute("content", /telephone=no/);

  const manifest = await (await request.get("/manifest.webmanifest")).json();
  expect(manifest).toMatchObject({ short_name: "goliatt", display: "standalone", start_url: "/", scope: "/" });
  for (const src of [...manifest.icons.map((i: { src: string }) => i.src), "/apple-icon.png"]) {
    const icon = await request.get(src);
    expect(icon.ok(), src).toBe(true);
    expect(icon.headers()["content-type"]).toBe("image/png");
  }
});

test("on the iPhone the message bar keeps clear of the home bar and fields don't zoom", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page);
  // 0.5rem plus the home bar's inset (0 here: Chromium isn't an iPhone, but the rule must apply).
  const form = page.locator("form").filter({ has: page.getByLabel("Message") });
  expect(await form.evaluate((f) => getComputedStyle(f).paddingBottom)).toBe("8px");
  // Fields at 16px on iOS (only WebKit on iOS matches -webkit-touch-callout, so look at the rule).
  const rule = await page.evaluate(() => {
    for (const sheet of Array.from(document.styleSheets)) {
      for (const r of Array.from(sheet.cssRules)) {
        if (r instanceof CSSSupportsRule && r.conditionText.includes("-webkit-touch-callout")) return r.cssText;
      }
    }
    return "";
  });
  expect(rule).toMatch(/textarea[^}]*font-size: max\(16px, 1em\) !important/);
});

test("a key figure asks about itself", async ({ page }) => {
  await open(page);
  await page.getByTestId("kpis").getByRole("button", { name: /Arrivals · Departures/ }).click();
  await expect(page.getByText(/Who arrives and who leaves .* today\?/).last()).toBeVisible();
});

test("the Home button goes back to the start page", async ({ page }) => {
  await open(page);
  const home = page.getByRole("button", { name: "Home", exact: true });
  await expect(home).toHaveAttribute("aria-current", "page");
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy for the home test?");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  await expect(page.getByTestId("kpis")).toHaveCount(0);
  await home.click();
  await expect(page.getByTestId("kpis")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  // The logo goes there too.
  await page.getByRole("complementary", { name: "Conversations" })
    .getByRole("button", { name: /^How is occupancy for the home test\?/ }).click();
  await expect(page.getByTestId("kpis")).toHaveCount(0);
  await page.getByRole("button", { name: "Hotel Super Intelligence: Home" }).click();
  await expect(page.getByTestId("kpis")).toBeVisible();
});

test("Stop cancels a streaming answer", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Give me a slow answer");
  await box.press("Enter");
  const answer = page.getByTestId("assistant-message");
  await expect(answer).toContainText("streams slowly");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(answer).toContainText("Stopped.");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
});

test("an answer goes on after a reload, until Stop", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Another slow answer, please");
  await box.press("Enter");
  const answer = page.getByTestId("assistant-message");
  await expect(answer).toContainText("streams slowly");
  // The page comes back to the same answer, from its beginning and still being written.
  await page.reload();
  await expect(page.getByText("Another slow answer, please", { exact: true })).toBeVisible();
  await expect(answer).toContainText("This answer streams slowly");
  const before = (await answer.textContent())!.length;
  await expect.poll(async () => (await answer.textContent())!.length).toBeGreaterThan(before);
  // Stop ends it in the agent too, so its question isn't kept.
  const stopped = page.waitForResponse((r) => r.url().endsWith("/stop"));
  await page.getByRole("button", { name: "Stop" }).click();
  expect((await stopped).status()).toBe(204);
  await expect(answer).toContainText("Stopped.");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  const saved = await (await page.request.get("/api/conversations")).json();
  expect(saved.conversations.map((c: { title: string }) => c.title)).not.toContain("Another slow answer, please");
});

test("shows refusals as a failed message", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Please refuse this");
  await box.press("Enter");
  const alert = page.getByTestId("assistant-message").getByRole("alert");
  await expect(alert).toContainText("declined");
  await expect(alert).toContainText("not added to the conversation");
  // "Try again" asks the same question in its place, not below it.
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByTestId("assistant-message")).toHaveCount(1);
  await expect(page.getByText("Please refuse this", { exact: true })).toHaveCount(1);
  await expect(page.getByTestId("assistant-message").getByRole("alert")).toContainText("declined");
});

test("charts render inline with tooltips, a data table and a PNG download", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Make a chart of monthly occupancy by hotel");
  await box.press("Enter");

  const chart = page.getByTestId("chart");
  await expect(chart).toBeVisible();
  const canvas = chart.getByTestId("chart-canvas");
  await expect(canvas.locator("svg")).toContainText("Occupancy by hotel");
  await expect(canvas.locator("svg")).toContainText("LIS");  // legend
  await expect(page.getByTestId("assistant-message")).toContainText("peaked in summer");

  // Pointing at a point shows its values.
  const point = await canvas.locator(".mark-symbol path").nth(5).boundingBox();
  await page.mouse.move(point!.x + point!.width / 2, point!.y + point!.height / 2, { steps: 5 });
  const tooltip = page.locator("#vg-tooltip-element");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText(/(October|November|December) 2025/);
  await expect(tooltip).toContainText("Hotel");
  await expect(tooltip).toContainText("%");

  await chart.getByRole("button", { name: "Show data" }).click();
  await expect(chart.locator("tbody tr")).toHaveCount(12);
  await expect(chart.locator("thead th")).toHaveText(["Period", "BCN", "LIS", "OPO"]);

  // The same chart as bars, then back to lines.
  const types = chart.getByRole("group", { name: "Chart type" });
  await expect(types.getByRole("button", { name: "Lines" })).toHaveAttribute("aria-pressed", "true");
  await types.getByRole("button", { name: "Bars" }).click();
  await expect(canvas.locator(".mark-rect path").first()).toBeVisible();
  await expect(canvas.locator("svg")).toContainText("Occupancy by hotel");
  await types.getByRole("button", { name: "Lines" }).click();
  await expect(canvas.locator(".mark-rect path")).toHaveCount(0);

  // Full screen, closed with Escape.
  await chart.getByRole("button", { name: "Full screen" }).click();
  const dialog = page.getByRole("dialog", { name: "Occupancy by hotel" });
  await expect(dialog.getByTestId("chart-canvas").locator("svg")).toContainText("Occupancy by hotel");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const href = await chart.getByRole("link", { name: "Download PNG" }).getAttribute("href");
  const png = await page.request.get(href!);
  expect(png.status()).toBe(200);
  expect(png.headers()["content-type"]).toBe("image/png");
});

test("bar charts with a trend line and a second axis", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Bar chart of monthly occupancy with a trend line");
  await box.press("Enter");
  const svg = page.getByTestId("chart-canvas").locator("svg");
  await expect(svg).toContainText("Occupancy and ADR");
  await expect(svg.locator(".mark-rect path")).toHaveCount(12);  // the bars
  await expect(svg.locator(".mark-line path")).toHaveCount(2);  // the trend and the ADR line
  await expect(svg).toContainText("ADR");  // right-hand axis title
  await expect(page.getByTestId("assistant-message")).toContainText("trend line");
});

for (const [prompt, ext, magic] of [
  ["Export the monthly KPIs to Excel", "xlsx", "PK"],
  ["Build a Q3 deck for the owners", "pptx", "PK"],
  ["Write an occupancy report", "pdf", "%PDF"],
] as const) {
  test(`creates a downloadable ${ext}`, async ({ page }) => {
    await open(page);
    const box = page.getByLabel("Message");
    await box.fill(prompt);
    await box.press("Enter");
    const card = page.getByTestId("artifact");
    await expect(card).toContainText(`.${ext}`);
    await expect(page.getByTestId("assistant-message")).toContainText("tokens in");

    const downloadPromise = page.waitForEvent("download");
    await card.getByRole("link", { name: "Download" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${ext}$`));
    const fs = await import("node:fs/promises");
    const bytes = await fs.readFile((await download.path())!);
    expect(bytes.subarray(0, magic.length).toString()).toBe(magic);
  });
}

test("an attached Excel file becomes a report in its layout", async ({ page }) => {
  await open(page);
  const send = page.getByRole("button", { name: "Send" });
  // Files of other kinds are refused before they're sent.
  await page.getByTestId("file-input").setInputFiles({ name: "setup.exe", mimeType: "application/octet-stream", buffer: Buffer.from("x") });
  await expect(page.getByRole("status")).toContainText("can't be attached");
  await expect(page.getByTestId("pending-file")).toHaveCount(0);

  await page.getByTestId("file-input").setInputFiles("e2e/fixtures/layout.xlsx");
  const pending = page.getByTestId("pending-file");
  await expect(pending).toContainText("layout.xlsx");
  await expect(pending).toContainText("KB"); // uploaded
  await pending.getByRole("button", { name: "Remove layout.xlsx" }).click();
  await expect(pending).toHaveCount(0);
  await expect(send).toBeDisabled();

  await page.getByTestId("file-input").setInputFiles("e2e/fixtures/layout.xlsx");
  await expect(pending).toContainText("KB");
  await page.getByLabel("Message").fill("Fill this template with last quarter");
  await send.click();
  await expect(pending).toHaveCount(0);
  await expect(page.getByTestId("attachment")).toContainText("layout.xlsx");

  const answer = page.getByTestId("assistant-message");
  await expect(answer).toContainText("I filled in your template");
  await expect(answer.getByTestId("how")).toContainText("3 steps");
  const card = answer.getByTestId("artifact");
  await expect(card).toContainText("layout.xlsx");
  const [download] = await Promise.all([page.waitForEvent("download"), card.getByRole("link", { name: "Download" }).click()]);
  expect(download.suggestedFilename()).toBe("layout.xlsx");

  // The attachment is still on the message when the conversation is opened again.
  await page.reload();
  await expect(page.getByTestId("attachment")).toContainText("layout.xlsx");
  await expect(page.getByTestId("assistant-message")).toContainText("I filled in your template");
});

test("pictures and Google files can be attached from the paperclip", async ({ page }) => {
  await open(page);
  const clip = page.getByRole("button", { name: "Attach a file" });
  const pending = page.getByTestId("pending-file");
  await clip.click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Upload files" }).click()]);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await chooser.setFiles({ name: "lobby.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await expect(pending).toContainText("lobby.png");

  // A private Google file says how to share it, and the link stays to try again.
  await clip.click();
  const link = page.getByLabel("Google Docs, Sheets or Slides link");
  await link.fill("https://docs.google.com/spreadsheets/d/private-file-0123456789/edit");
  await link.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "private" })).toContainText("Anyone with the link");
  await expect(link).toHaveValue(/private-file/);
  await link.fill("https://docs.google.com/spreadsheets/d/shared-file-0123456789/edit#gid=0");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(link).toHaveCount(0); // the panel closed
  await expect(pending).toHaveCount(2);
  await expect(pending.last()).toContainText("Budget 2026.xlsx");
  await pending.last().getByRole("button", { name: "Remove Budget 2026.xlsx" }).click();

  await page.getByLabel("Message").fill("What is in this picture?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("attachment")).toContainText("lobby.png");
  await expect(page.getByTestId("assistant-message")).toContainText("I can see your picture.");
});

test("a message waits for the Google file being added to it", async ({ page }) => {
  await open(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/uploads/google", async (route) => {
    await held;
    await route.continue();
  });
  const pending = page.getByTestId("pending-file");
  const send = page.getByRole("button", { name: "Send" });
  await page.getByRole("button", { name: "Attach a file" }).click();
  const link = page.getByLabel("Google Docs, Sheets or Slides link");
  await link.fill("https://docs.google.com/spreadsheets/d/private-file-0123456789/edit");
  await link.press("Enter");
  await expect(pending).toContainText("Google file");
  await page.getByLabel("Message").click(); // the panel closes
  await expect(link).toHaveCount(0);
  await page.getByLabel("Message").fill("What does it say?");
  await expect(send).toBeDisabled();
  answer();
  await expect(page.getByRole("status")).toContainText("private");
  await expect(pending).toHaveCount(0);
  await expect(send).toBeEnabled();
});

test("a Google link in a message is attached to it", async ({ page }) => {
  await open(page);
  await page.getByLabel("Message").fill("Fill this template https://docs.google.com/spreadsheets/d/shared-file-0123456789/edit");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("attachment")).toContainText("Budget 2026.xlsx");
  await expect(page.getByTestId("assistant-message")).toContainText("I filled in your template");
  await page.reload();
  await expect(page.getByTestId("attachment")).toContainText("Budget 2026.xlsx");
});

test("saves conversations to reopen, reload and delete from the sidebar", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy for the sidebar test?");
  await box.press("Enter");
  await expect(page.getByTestId("assistant-message")).toContainText("tokens in");
  await expect(page).toHaveURL(/\?c=conv_[0-9a-f]{16}$/);

  const sidebar = page.getByRole("complementary", { name: "Conversations" });
  const item = sidebar.getByRole("button", { name: /^How is occupancy for the sidebar test\?/ });
  await expect(item).toHaveAttribute("aria-current", "true");
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByText("What would you like to know?")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);

  // Reopening replays the saved answer: tool step, results and the answer text.
  await item.click();
  const answer = page.getByTestId("assistant-message");
  await expect(answer.locator("details details", { hasText: "Fetched KPIs" })).toContainText("3 rows");
  await expect(answer).toContainText("tokens in");
  await expect(page.getByText("How is occupancy for the sidebar test?", { exact: true }).last()).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("assistant-message")).toContainText("tokens in");

  // Pin and rename it; search finds it by its new name.
  await sidebar.getByRole("button", { name: /^Pin “How is occupancy for the sidebar test\?”/ }).click();
  await expect(sidebar.getByRole("heading", { name: "Pinned" })).toBeVisible();
  await sidebar.getByRole("button", { name: /^Rename “How is occupancy for the sidebar test\?”/ }).click();
  const rename = page.getByRole("dialog", { name: "New name" });
  await rename.getByLabel("New name").fill("Sidebar test, renamed");
  await rename.getByRole("button", { name: "Save" }).click();
  const renamed = sidebar.getByRole("button", { name: /^Sidebar test, renamed/ });
  await expect(renamed).toBeVisible();
  await sidebar.getByLabel("Search conversations").fill("renamed");
  await expect(renamed).toBeVisible();
  await sidebar.getByLabel("Search conversations").fill("nothing like this");
  await expect(sidebar).toContainText("No conversations match.");
  await sidebar.getByLabel("Search conversations").fill("");

  await sidebar.getByRole("button", { name: /Delete “Sidebar test, renamed”/ }).click();
  await page.getByRole("dialog", { name: "Delete “Sidebar test, renamed”?" }).getByRole("button", { name: "Delete" }).click();
  await expect(renamed).toHaveCount(0);
  await expect(page.getByText("What would you like to know?")).toBeVisible();
});

test("on phones the key figures fit on screen without trend lines", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const kpis = page.getByTestId("kpis");
  const box = await kpis.boundingBox();
  expect(box!.y + box!.height).toBeLessThan(844); // all seven, no swiping
  expect(box!.width).toBeLessThanOrEqual(390);
  await expect(kpis.locator("svg")).toHaveCount(6); // the trend lines are there (arrivals has none)...
  for (const line of await kpis.locator("svg").all()) await expect(line).toBeHidden(); // ...but hidden
  const questions = page.getByRole("region", { name: "What would you like to know?" });
  await expect(questions.locator("button:visible").filter({ hasNotText: /^(All|Occupancy|Rates|Channels|Bookings|Forecast|Charts & documents|More questions)$/ })).toHaveCount(3);
  await expect(page.getByRole("button", { name: "New chat" })).toBeVisible(); // in the header
});

test("on phones the conversation list opens as a drawer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page);
  const sidebar = page.getByRole("complementary", { name: "Conversations" });
  await expect(sidebar).toBeHidden();
  await page.getByRole("button", { name: "Show conversations" }).click();
  // Open, it's a modal drawer: focus moves in, and Escape closes it and gives focus back.
  const drawer = page.getByRole("dialog", { name: "Conversations" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show conversations" })).toBeFocused();
  await page.getByRole("button", { name: "Show conversations" }).click();
  await drawer.getByRole("button", { name: "Close" }).click();
  await expect(sidebar).toBeHidden();
  // On phones the period is picked in the header, in a conversation too, and nothing spills
  // past the screen's edge.
  await expect(page.getByLabel("Period", { exact: true })).toBeVisible();
  await page.getByLabel("Message").fill("How is occupancy on a phone?");
  await page.getByLabel("Message").press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  await expect(page.getByLabel("Period", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test.describe("in Latin American Spanish", () => {
  test.use({ locale: "es-MX" });

  test("follows the browser language, answers in Spanish, and remembers the switch", async ({ page }) => {
    await open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "es-419");
    await expect(page.getByRole("heading", { name: "¿Qué te gustaría saber?" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recomendaciones del día", exact: true })).toBeVisible();
    await expect(page.getByTestId("recommendations")).toContainText("Reducir las cancelaciones de OTA");

    await page.getByRole("button", { name: /¿Qué canales le traen/ }).click();
    const answer = page.getByTestId("assistant-message");
    await expect(answer.locator("details details", { hasText: "Ejecutó una consulta SQL" })).toContainText("7 filas");
    await expect(answer.getByTestId("how")).toContainText("Ver cómo lo calculé");
    await expect(page.getByTestId("suggestions")).toContainText("Compáralo con 2024");
    await expect(answer).toContainText("Esto es lo que muestra la base de datos");
    await expect(answer).toContainText("tokens de entrada");

    await page.getByRole("button", { name: "Menú de la cuenta" }).click();
    await page.getByLabel("Idioma").selectOption("en");
    await expect(page.getByRole("button", { name: "New chat" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.reload();
    await page.getByRole("button", { name: "Account menu" }).click();
    await expect(page.getByLabel("Language")).toHaveValue("en"); // the cookie beats the browser language
    await page.getByLabel("Language").selectOption("es");
    await page.reload();
    await expect(page.getByRole("button", { name: "Nuevo chat" })).toBeVisible();
  });

  test("charts get Spanish dates and controls", async ({ page }) => {
    await open(page);
    const box = page.getByLabel("Mensaje");
    await box.fill("Hazme un gráfico de la ocupación mensual");
    await box.press("Enter");
    const chart = page.getByTestId("chart");
    await expect(chart).toContainText("Ocupación por hotel");
    await chart.getByRole("button", { name: "Ver datos" }).click();
    await expect(chart.locator("tbody tr").first()).toContainText("octubre de 2025");
    await expect(chart.getByRole("link", { name: "Descargar PNG" })).toBeVisible();
    await expect(page.getByTestId("assistant-message")).toContainText("Los tres hoteles tuvieron su pico en verano.");
  });
});

test.describe("light and dark colors", () => {
  test.use({ colorScheme: "dark" }); // the system preference doesn't decide: light is the default

  test("starts light, switches to dark, and remembers the choice", async ({ page }) => {
    await open(page);
    const html = page.locator("html");
    const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    await expect(html).not.toHaveClass(/dark/);
    const light = await background();

    const menu = page.getByRole("button", { name: "Account menu" });
    await menu.click();
    await page.getByRole("button", { name: "Switch to dark mode" }).click();
    await expect(html).toHaveClass(/dark/);
    expect(await background()).not.toBe(light);
    const bars = page.locator('meta[name="theme-color"]'); // the browser's and iPhone's bars follow
    await expect(bars).toHaveAttribute("content", "#0c0a09");

    await page.reload();
    await expect(html).toHaveClass(/dark/); // rendered dark by the server, no flash of light
    await expect(bars).toHaveAttribute("content", "#0c0a09");
    await menu.click();
    await page.getByRole("button", { name: "Switch to light mode" }).click();
    await expect(html).not.toHaveClass(/dark/);
    await page.reload();
    await menu.click();
    await expect(page.getByRole("button", { name: "Switch to dark mode" })).toBeVisible();
    expect(await background()).toBe(light);
  });
});

test("an interface is drawn in the answer, kept with it, and a click asks the next question", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("request", (r) => /^https?:\/\/(?!127\.0\.0\.1)/.test(r.url()) && problems.push(r.url()));
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Show me a dashboard");
  await box.press("Enter");

  const answer = page.getByTestId("assistant-message").first();
  const drawn = answer.getByTestId("interface");
  // Two queries, then the interface piece by piece.
  await expect(answer.getByTestId("answer-actions")).toBeVisible({ timeout: 15_000 });
  await expect(drawn).toHaveCount(1);
  await expect(drawn.getByRole("heading", { name: "Performance of all hotels" })).toBeVisible();
  await expect(drawn.getByRole("button", { name: /Occupancy · last month\s*\d+\.\d%/ })).toBeVisible();
  // The app's own chart and table, with the figures of the database.
  await expect(drawn.locator("svg.marks path[aria-roledescription='line mark'], svg.marks .mark-line path").first()).toBeVisible();
  await drawn.getByRole("button", { name: "Show data" }).click();
  await expect(drawn.locator("table").first().locator("tbody tr")).toHaveCount(12);
  const hotels = drawn.locator("figure", { hasText: "Last quarter by hotel" });
  await expect(hotels.locator("tbody tr")).toHaveCount(3);
  await expect(hotels.locator("tbody tr").first()).toContainText(/BCN\s*\d+\.\d%\s*€\d+/);
  // The answer reads on its own, without the interface.
  await expect(answer.locator(".markdown")).toHaveText("Occupancy and rates moved together over the last twelve months.");

  await drawn.getByRole("button", { name: "See cancellations by channel" }).click();
  await expect(page.locator("#main").getByText("Which booking channels have the highest cancellation rates this year?")).toBeVisible();
  await expect(page.getByTestId("assistant-message").nth(1).getByTestId("answer-actions")).toBeVisible();
  expect(problems).toEqual([]);

  await page.reload();
  await expect(drawn.getByRole("button", { name: /Occupancy · last month/ })).toBeVisible();
});

test("a form in an answer sends what was picked as the next message", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("I want to compare dates");
  await box.press("Enter");
  const drawn = page.getByTestId("interface");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  await drawn.getByRole("button", { name: /Lisbon/ }).click();
  await drawn.getByRole("option", { name: /Barcelona/ }).click();
  await drawn.getByRole("radio", { name: "ADR" }).click();
  await drawn.getByLabel("Note").fill("weekends only");
  await drawn.getByRole("button", { name: "Compare", exact: true }).click();
  const asked = page.getByText("Compare these dates with last year");
  await expect(asked).toContainText("Hotel: BCN");
  await expect(asked).toContainText("From: 2026-07-01");
  await expect(asked).toContainText("Measure: adr");
  await expect(asked).toContainText("Note: weekends only");
  await expect(page.getByTestId("answer-actions")).toHaveCount(2);
});

test("an interface with tabs switches between them without asking", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(m.text()));
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Show me tabs");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  const drawn = page.getByTestId("interface");
  await expect(drawn.getByText("On track")).toBeVisible();
  await expect(drawn.locator("strong", { hasText: "Direct" })).toBeVisible();
  await expect(drawn.locator("svg.marks")).toHaveCount(2);

  await drawn.getByRole("tab", { name: "Options" }).click();
  await expect(drawn.getByText("On track")).toBeHidden();
  await expect(page.getByTestId("assistant-message")).toHaveCount(1);
  await expect(drawn.getByLabel("Channel")).toHaveCSS("padding-left", "18px");
  await drawn.getByRole("checkbox", { name: "Only city hotels" }).click();
  await drawn.getByRole("radio", { name: "3" }).click();
  await drawn.getByRole("button", { name: "Show", exact: true }).click();
  const asked = page.locator("#main").getByText("Show it with these options");
  await expect(asked).toContainText("Cities: false");
  await expect(asked).toContainText("Channel: ota");
  await expect(asked).toContainText("Nights: 3");
  await expect(page.getByTestId("answer-actions")).toHaveCount(2);
  expect(problems).toEqual([]);
});

test("an interface with a mistake is drawn again without showing it", async ({ page }) => {
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Draw something broken");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  await expect(page.getByTestId("interface")).toHaveCount(1);
  await expect(page.getByTestId("interface")).toContainText("Hotels");
  await expect(page.getByText("The group has three hotels.")).toBeVisible();
});

test("on phones an interface fits the screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await open(page);
  const box = page.getByLabel("Message");
  await box.fill("Show me a dashboard");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible({ timeout: 15_000 });
  const right = await page.getByTestId("interface").evaluate((el) =>
    Math.max(...Array.from(el.querySelectorAll("button, figure, h1, h2, h3, svg"), (e) => e.getBoundingClientRect().right)));
  expect(right).toBeLessThanOrEqual(375);
});

test("rate-limits chat messages and says when to retry", async ({ request }) => {
  // The test server allows CHAT_LIMIT messages per 10 minutes per client; earlier tests used some.
  let status = 200;
  let body: { detail?: string } = {};
  for (let i = 0; i <= CHAT_LIMIT && status !== 429; i++) {
    const r = await request.post("/api/chat", { data: { message: "" } }); // rejected by the agent, still counted
    status = r.status();
    if (status === 429) body = await r.json();
  }
  expect(status).toBe(429);
  expect(body.detail).toMatch(/Try again in \d+ seconds/);
});
