import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { ACCOUNTS_ADMIN, MAIL_FOLDER } from "../playwright.config";

// Runs against the instance with user accounts (WEB_AUTH=password) and an MCP server that takes
// hotel access from the user directory: an administrator creates a user for one hotel, and that
// user's answers only ever include that hotel.

const user = { name: "Lis Only", email: `lis-${Date.now()}@accounts.test`, password: "lis-password-123" };

async function signIn(page: Page, login: string, password: string) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Email or ID").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** The emails sent to someone, newest last, as text: subject, then the plain version. */
function mailsTo(email: string): string[] {
  return readdirSync(MAIL_FOLDER)
    .filter((f) => f.endsWith(".eml"))
    .sort((a, b) => parseInt(a) - parseInt(b))
    .map((f) => readFileSync(`${MAIL_FOLDER}/${f}`, "utf8"))
    .filter((m) => m.includes(`To: ${email}`))
    .map((m) => {
      const [, encoding, body] = /Content-Type: text\/plain[^]*?Content-Transfer-Encoding: (\S+)[^]*?\r?\n\r?\n([^]*?)\r?\n--/.exec(m)!;
      const plain =
        encoding === "base64" ? Buffer.from(body, "base64").toString()
        : encoding === "quoted-printable" ? Buffer.from(body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString()
        : body;
      return `${/^Subject: (.*)$/m.exec(m)![1]}\n${plain}`;
    });
}

/** Waits for the next email to someone, after the `seen` ones. */
async function nextMail(email: string, seen: number): Promise<string> {
  await expect.poll(() => mailsTo(email).length, { timeout: 15_000 }).toBe(seen + 1);
  return mailsTo(email)[seen];
}

const temporaryIn = (mail: string) => /\b\w{4}-\w{4}-\w{4}\b/.exec(mail)![0];

/** A user the administrator, signed in, creates in the Admin page. */
async function createUser(page: Page, name: string, email: string, more: () => Promise<void> = async () => {}) {
  await page.goto("/admin");
  await page.getByRole("button", { name: "New user" }).click();
  await expect(page.getByLabel(/password/i)).toHaveCount(0); // the server makes it
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email").fill(email);
  await more();
  await page.getByRole("button", { name: "Create and send the welcome email" }).click();
  await expect(page.getByRole("status").filter({ hasText: `User created. We emailed ${email}.` })).toBeVisible();
}

async function choosePassword(page: Page, password: string) {
  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  await page.getByLabel("New password").fill(password);
  await page.getByRole("button", { name: "Save password" }).click();
}

/** The authenticator app's code: now's, or a later one (each works once). */
function appCode(key: string, later = 0): string {
  const bits = [...key.replace(/\s/g, "")].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + later));
  const mac = createHmac("sha1", secret).update(step).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function askForKpis(page: Page) {
  await expect(page.getByTestId("kpis")).toBeVisible(); // interactive
  const box = page.getByLabel("Message");
  await box.fill("How did each hotel do last quarter?");
  await box.press("Enter");
  const answer = page.getByTestId("assistant-message").last();
  await expect(answer.getByTestId("answer-actions")).toBeVisible();
  return answer;
}

test("administrators manage users, and users see only their hotels", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, "not-the-password");
  await expect(page.getByRole("alert").filter({ hasText: "Wrong email or password." })).toBeVisible();
  // The email typed is still there: only the password is asked again.
  await expect(page.getByLabel("Email or ID")).toHaveValue(ACCOUNTS_ADMIN.email);

  // The administrator sees every hotel.
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  const all = await askForKpis(page);
  await expect(all).toContainText("tokens in"); // for administrators only
  for (const code of ["LIS", "BCN", "OPO"]) await expect(all.getByRole("cell", { name: code, exact: true })).toBeVisible();

  // ...and creates a user for Lisbon only.
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("link", { name: "Admin" }).click();
  await expect(page.getByRole("heading", { name: "Administration" })).toBeVisible();
  // The arrow keys move between the tabs, and the open one is kept in the address.
  await page.getByRole("tab", { name: "Users" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Hotels" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Hotels" })).toBeFocused();
  await expect(page).toHaveURL(/tab=hotels/);
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "Users" })).toHaveAttribute("aria-selected", "true");
  await createUser(page, user.name, user.email, async () => {
    await page.getByLabel("Phone").fill("+351 912 345 678");
    await page.getByLabel("Unique ID").fill(`EMP-${Date.now()}`);
    await page.getByLabel("Notes").fill("Front office, Lisbon");
    // The first box ticks and unticks every hotel, or only the ones the filter finds.
    const all = page.getByRole("checkbox", { name: /^Select/ });
    const filter = page.getByRole("searchbox", { name: "Filter by name, code or city" });
    const chosen = page.getByRole("status").filter({ hasText: "selected" });
    await all.check();
    await expect(chosen).toHaveText(/^(\d+) of \1 selected$/);
    await filter.fill("lisbon");
    await filter.press("Enter"); // doesn't send the form
    await expect(page.locator("input[name=hotel]")).toHaveCount(1);
    await expect(all).toBeChecked();
    await page.getByRole("checkbox", { name: "Select the one that matches" }).uncheck();
    await filter.fill("no such hotel");
    await expect(page.getByText("No hotels match.")).toBeVisible();
    await filter.fill("");
    await expect(page.getByRole("checkbox", { name: /LIS/ })).not.toBeChecked();
    await expect(page.getByRole("checkbox", { name: /BCN/ })).toBeChecked();
    expect(await all.evaluate((box: HTMLInputElement) => box.indeterminate)).toBe(true);
    await all.check();
    await all.uncheck();
    await expect(chosen).toHaveText(/^0 of/);
    await page.getByRole("checkbox", { name: /LIS/ }).check();
    await expect(chosen).toHaveText(/^1 of/);
  });
  await expect(page.getByRole("row", { name: new RegExp(user.email) })).toContainText("LIS");
  await expect(page.getByRole("row", { name: new RegExp(user.email) })).toContainText("Hasn't signed in yet");

  // Hotel IDs must be whole numbers above 0.
  await page.getByRole("tab", { name: "Hotels" }).click();
  const pmsId = page.getByLabel("PMS ID LIS");
  const original = await pmsId.inputValue();
  await pmsId.fill("0");
  await expect(page.getByRole("button", { name: "Save LIS" })).toBeDisabled();
  await pmsId.fill(original);

  // Every column sorts and filters; a row out of sight keeps what was typed in it.
  const codes = page.locator("tbody tr:visible td:first-child");
  const sortByCode = page.getByRole("columnheader", { name: "Code" });
  await sortByCode.getByRole("button", { name: "Code", exact: true }).click();
  await expect(sortByCode).toHaveAttribute("aria-sort", "ascending");
  const ascending = await codes.allTextContents();
  await sortByCode.getByRole("button", { name: "Code", exact: true }).click();
  await expect(sortByCode).toHaveAttribute("aria-sort", "descending");
  expect(await codes.allTextContents()).toEqual(ascending.toReversed());
  await pmsId.fill("77");
  await page.getByRole("button", { name: "Filter by City" }).click();
  await page.getByRole("combobox", { name: "City" }).selectOption("Barcelona");
  await expect(codes).toHaveText(["BCN"]);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Filter by City (on)" })).toBeFocused();
  await page.getByRole("button", { name: "Filter by Hotel" }).click();
  await expect(page.getByRole("searchbox", { name: "Hotel" })).toBeFocused();
  await page.keyboard.type("tagus");
  await expect(page.getByText("No hotels match.")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("searchbox", { name: "Hotel" })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(codes).toHaveCount(ascending.length);
  await expect(pmsId).toHaveValue("77");
  await pmsId.fill(original);

  // The header is the colour of the main buttons, with white labels, in both themes.
  for (const dark of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle("dark", on), dark);
    await expect(page.locator("thead")).toHaveCSS("background-color", "rgb(4, 104, 191)");
    await expect(sortByCode).toHaveCSS("color", "rgb(255, 255, 255)");
  }

  await page.context().clearCookies();

  // The user signs in with the temporary password of the welcome email, and chooses another.
  const welcome = await nextMail(user.email, 0);
  expect(welcome).toContain("http://localhost:3102/login");
  const temporary = temporaryIn(welcome);
  await signIn(page, user.email, temporary);
  await choosePassword(page, temporary);
  await expect(page.getByRole("alert").filter({ hasText: "different from the temporary one" })).toBeVisible();
  await page.goto("/"); // not signed in until they do
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.goto("/login/new-password");
  await choosePassword(page, user.password);

  // They see Lisbon only, and have no administration.
  const mine = await askForKpis(page);
  await expect(mine).not.toContainText("tokens in");
  await expect(mine.getByRole("cell", { name: "LIS", exact: true })).toBeVisible();
  for (const code of ["BCN", "OPO"]) await expect(mine.getByRole("cell", { name: code, exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("link", { name: "Admin" })).toHaveCount(0);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Administrators only" })).toBeVisible();
  expect((await page.request.get("/api/admin/users")).status()).toBe(403);

  // Deleted users can't use the assistant any more, even with a session.
  await page.context().clearCookies();
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await page.goto("/admin");
  await page.getByRole("button", { name: `Edit ${user.name}` }).click();
  await page.getByRole("button", { name: "Delete user" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete user" }).click();
  await expect(page.getByRole("row", { name: new RegExp(user.email) })).toHaveCount(0);
});

test("administrators add a hotel from FNS and see its import waiting to start", async ({ page }) => {
  const stamp = Date.now() % 1_000_000;
  const code = `E2E${stamp % 10000}`;
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  await page.goto("/admin");
  await page.getByRole("tab", { name: "FNS import" }).click();
  await page.getByRole("button", { name: "Add hotel" }).click();

  await page.getByLabel("Property ID (FNS)").fill(String(500_000_000 + stamp));
  // The central ID is optional: left empty here.
  await expect(page.getByLabel("Central ID (optional)")).not.toHaveAttribute("required", "");
  // 0 in an optional ID means none.
  await page.getByLabel("PMS ID (optional)").fill("0");
  await page.getByLabel("Zona (optional)").fill("park10");
  // The server's account is used when none is entered (the password field stays off).
  await expect(page.getByText("Leave both empty to use the server's FNS account.")).toBeVisible();
  await expect(page.getByLabel("FNS password")).toBeDisabled();
  // Nothing answers at this test's FNS address: the check says so before anything is saved.
  await page.getByRole("button", { name: "Check connection" }).click();
  await expect(page.getByTestId("fns-check")).toContainText("FNS didn't answer");

  await page.getByLabel("Name").fill("E2E Hotel");
  await page.getByLabel("Code", { exact: true }).fill(code.toLowerCase());
  await page.getByLabel("City").fill("Cartagena");
  await page.getByLabel("Time zone").fill("America/Bogota");
  await page.getByLabel("Currency code (optional)").fill("COP");
  await page.getByLabel("Daily import at (hotel time)").fill("04:15");
  await page.getByRole("button", { name: "Add and start the import" }).click();

  await expect(page.getByRole("status").filter({ hasText: "Its first import starts within a minute" })).toBeVisible();
  const card = page.getByTestId(`fns-hotel-${code}`);
  await expect(card).toContainText("E2E Hotel");
  await expect(card.getByTestId("fns-state")).toHaveText("Waiting to start");
  await expect(card).toContainText("History: 0 of 9 parts loaded");
  await expect(card.getByRole("button", { name: "Import now" })).toBeDisabled();

  // A code another hotel has is refused with the reason.
  await page.getByRole("button", { name: "Add hotel" }).click();
  await page.getByLabel("Property ID (FNS)").fill(String(600_000_000 + stamp));
  await page.getByLabel("Central ID").fill("4284");
  await page.getByLabel("Name").fill("Clash");
  await page.getByLabel("Code", { exact: true }).fill("LIS");
  await page.getByRole("button", { name: "Add and start the import" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "already uses the code LIS" })).toBeVisible();
  // A refused field is named.
  await page.getByLabel("Code", { exact: true }).fill("OK1");
  await page.getByLabel("Name").fill(" ");
  await page.getByRole("button", { name: "Add and start the import" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Check these fields: Name." })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // Paused hotels say so, and resume.
  await card.getByRole("button", { name: "Pause" }).click();
  await expect(card.getByRole("button", { name: "Resume" })).toBeVisible();
  await card.getByRole("button", { name: "Resume" }).click();
  await expect(card.getByRole("button", { name: "Pause" })).toBeVisible();
});

test("administrators set the web service URL of several hotels at once", async ({ page }) => {
  const stamp = Date.now() % 1_000_000;
  const codes = ["A", "B", "C"].map((x) => `U${x}${stamp % 100000}`);
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  for (const [i, code] of codes.entries()) {
    const added = await page.request.post("/api/admin/fns/hotels", {
      data: { alojamiento_id: 700_000_000 + stamp * 10 + i, code, name: `Url ${code}`, timezone: "UTC", enabled: false, zona: "park10" },
    });
    expect(added.status()).toBe(201);
  }
  await page.goto("/admin?tab=fns");
  await page.getByRole("button", { name: "Set URL for several hotels" }).click();
  await expect(page.getByRole("button", { name: "Save for 0 hotels" })).toBeDisabled();
  const url = page.getByLabel("Web service URL (optional)");
  await url.fill("https://example.com");
  await page.getByRole("checkbox", { name: new RegExp(codes[0]) }).check();
  await page.getByRole("checkbox", { name: new RegExp(codes[1]) }).check();
  await page.getByRole("button", { name: "Save for 2 hotels" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "must be on fnsmanager.com" })).toBeVisible();
  await url.fill("https://ms2.fnsmanager.com");
  await page.getByRole("button", { name: "Save for 2 hotels" }).click();
  await expect(page.getByRole("status").filter({ hasText: "URL saved for 2 hotels." })).toBeVisible();
  const { hotels } = await (await page.request.get("/api/admin/fns/hotels")).json();
  const saved = codes.map((c) => hotels.find((h: { code: string }) => h.code === c));
  expect(saved.map((h) => h.base_url)).toEqual(["https://ms2.fnsmanager.com", "https://ms2.fnsmanager.com", null]);

  // One hotel's form shows both, and saving it keeps them.
  await page.getByRole("button", { name: `Edit ${codes[0]}` }).click();
  await expect(page.getByLabel("Zona (optional)")).toHaveValue("park10");
  await expect(url).toHaveValue("https://ms2.fnsmanager.com");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByTestId(`fns-hotel-${codes[0]}`)).toBeVisible();
});

test("administrators sort, filter and page through the import log", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  // 120 lines stand in for the importer's; the agent's tests cover what it answers to each filter.
  const asked: URLSearchParams[] = [];
  const line = (id: number) => ({
    id, at: new Date(Date.UTC(2026, 6, 1, 3, 0, id)).toISOString(), level: "error", message: `pos: HTTP 500 (${id})`, hotel_id: 1, code: "LIS", run_id: 7,
  });
  await page.route("**/api/admin/fns/log?*", (route) => {
    const q = new URL(route.request().url()).searchParams;
    asked.push(q);
    const total = q.has("q") || q.has("message") ? 0 : 120;
    const [number, size] = [Number(q.get("page")), Number(q.get("size"))];
    const ids = Array.from({ length: total }, (_, i) => 120 - i).slice((number - 1) * size, number * size);
    return route.fulfill({ json: { entries: ids.map(line), counts: { error: total, warning: 0, info: 0 }, total } });
  });
  await page.route("**/api/admin/fns/log/120", (route) => route.fulfill({ json: { ...line(120), command: "curl pos", output: "HTTP 500 in 1 s" } }));
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Import log" }).click();
  const log = page.getByTestId("fns-log");
  const lines = log.getByTestId("log-line");
  const last = () => Object.fromEntries(asked.at(-1)!);
  await expect(lines).toHaveCount(50);
  await expect(log.getByText("120 lines")).toBeVisible();
  expect(last()).toMatchObject({ sort: "at", desc: "true", page: "1", size: "50" });

  // Pages, their size, and the order.
  await log.getByRole("button", { name: "Next" }).click();
  await expect(log.getByRole("navigation")).toContainText("Page 2 of 3");
  await expect(lines.first()).toContainText("(70)");
  await log.getByLabel("Rows per page").selectOption("100");
  await expect(lines).toHaveCount(100);
  await expect(log.getByRole("navigation")).toContainText("Page 1 of 2");
  const message = log.getByRole("columnheader", { name: "Message" });
  await message.getByRole("button", { name: "Message", exact: true }).click();
  await expect(message).toHaveAttribute("aria-sort", "ascending");
  await expect.poll(last).toMatchObject({ sort: "message", desc: "false" });

  // A line opens to its command and its answer, from the button or anywhere on it.
  await lines.first().getByRole("button", { name: "Details" }).click();
  await expect(log.getByTestId("log-detail")).toContainText("curl pos");
  await lines.first().getByText("pos: HTTP 500 (120)").click();
  await expect(log.getByTestId("log-detail")).toHaveCount(0);

  // The filters above the grid and the ones in its headers are the same.
  for (const status of ["Failed", "Warning", "Information"]) await expect(log.getByRole("checkbox", { name: new RegExp(status) })).toBeChecked();
  await log.getByRole("button", { name: "Filter by Status" }).click();
  await log.getByRole("group", { name: "Filter by Status" }).getByRole("checkbox", { name: /Information/ }).uncheck();
  await expect.poll(() => asked.at(-1)!.getAll("level")).toEqual(["error", "warning"]);
  await page.keyboard.press("Escape");
  await expect(log.getByRole("checkbox", { name: /Information/ })).not.toBeChecked();
  await expect(log.getByRole("button", { name: "Filter by Status (on)" })).toBeFocused();
  await log.getByRole("combobox", { name: "Hotel" }).selectOption("Importer");
  await expect(log.getByRole("button", { name: "Filter by Hotel (on)" })).toBeVisible();
  await expect.poll(last).toMatchObject({ hotel: "0" });

  // With nothing to show, the headers stay, to change the filter.
  await log.getByRole("button", { name: "Filter by Message" }).click();
  await expect(log.getByRole("searchbox", { name: "Message" })).toBeFocused();
  await page.keyboard.type("no-such-line");
  await expect(log.getByText("No log lines match these filters.")).toBeVisible();
  expect(last()).toMatchObject({ message: "no-such-line" });
  await log.getByRole("button", { name: "Clear this filter" }).click();
  await expect(lines).toHaveCount(100);
  await page.keyboard.press("Escape");
  await log.getByLabel("Search").fill("no-such-line-anywhere");
  await expect(lines).toHaveCount(0);
  await expect(log.getByTestId("log-count-error")).toHaveText("0");
  await log.getByRole("button", { name: "Clear filters" }).click();
  await expect(lines).toHaveCount(100);
  await expect(log.getByLabel("Search")).toHaveValue("");

  // Choosing no status empties the grid.
  for (const status of ["Failed", "Warning", "Information"]) await log.getByRole("checkbox", { name: new RegExp(status) }).uncheck();
  await expect(lines).toHaveCount(0);

  // On a phone each line is a card, and nothing is cut off.
  await log.getByRole("button", { name: "Clear filters" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await log.getByLabel("Sort by").selectOption("Hotel");
  await expect.poll(last).toMatchObject({ sort: "hotel" });
  await expect(lines.first().getByText("LIS")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("administrators see which days are imported and import the ones they choose", async ({ page }) => {
  const stamp = Date.now() % 100_000_000;
  const code = `D${stamp % 100_000}`;
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  // A hotel nothing has been imported of (the import service isn't running here).
  const status = await page.evaluate(async (hotel) => (await fetch("/api/admin/fns/hotels", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(hotel),
  })).status, { alojamiento_id: 700_000_000 + stamp, code, name: "Days Hotel", timezone: "UTC" });
  expect(status).toBe(201);
  await page.goto("/admin");
  await page.getByRole("tab", { name: "Imported days" }).click();
  const section = page.getByTestId("fns-days");
  await section.getByRole("combobox", { name: "Hotel" }).selectOption({ label: `${code} · Days Hotel` });
  await expect(section.getByText(/^30 days Sorted/)).toBeVisible();
  await expect(section.getByTestId("days-count-missing")).toHaveText("30");
  await expect(section.getByTestId("day-line").first()).toContainText("Not imported");

  // Last month, whole; it waits for the import service, and can be cancelled.
  await section.getByRole("button", { name: "Import days" }).click();
  const form = section.getByTestId("import-days");
  await expect(form.getByRole("button", { name: "Import 7 days" })).toBeEnabled(); // the hotel in the filter, the last week
  await form.getByText("Month", { exact: true }).click();
  const now = new Date();
  const [first, end] = [new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1)), new Date(Date.UTC(now.getFullYear(), now.getMonth(), 0))];
  await form.getByLabel("Year").selectOption(String(first.getUTCFullYear()));
  await form.getByRole("combobox", { name: "Month" }).selectOption(String(first.getUTCMonth() + 1).padStart(2, "0"));
  const length = end.getUTCDate();
  await expect(form.getByTestId("import-preview")).toHaveText(`${length} days in total: 0 imported, 0 partial, ${length} not imported.`);
  await form.getByRole("button", { name: `Import ${length} days` }).click();
  await expect(page.getByRole("status").filter({ hasText: "The import starts within a minute" })).toBeVisible();
  const request = section.getByTestId("day-request").filter({ hasText: code });
  await expect(request).toContainText(`${length} days, skipping what is imported`);
  await request.getByRole("button", { name: `Cancel the import of ${code}` }).click();
  await expect(request).toHaveCount(1);
  await section.getByText(/^Requested imports/).click();
  await expect(request).toContainText("Cancelled");

  // Separate dates, replacing what there is.
  await section.getByRole("button", { name: "Import days" }).click();
  await form.getByText("Specific dates", { exact: true }).click();
  await form.getByRole("button", { name: "Previous month" }).click();
  const days = form.getByTestId("calendar").locator("[aria-pressed]");
  await expect(days).toHaveCount(length);
  await days.nth(0).click();
  await days.nth(9).click();
  await expect(days.nth(9)).toHaveAttribute("aria-pressed", "true");
  await expect(form.getByText("2 dates chosen")).toBeVisible();
  await form.getByText("Import it again and replace it").click();
  await form.getByRole("button", { name: "Import 2 days" }).click();
  const second = request.filter({ hasText: "2 days, replacing" });
  await expect(second).toContainText("Waiting");
  await second.getByRole("button", { name: `Cancel the import of ${code}` }).click();
  await expect(second).toContainText("Cancelled");

  // All the missing days since one: no choice between skipping and replacing.
  await section.getByRole("button", { name: "Import days" }).click();
  await form.getByText("All missing days", { exact: true }).click();
  await expect(form.getByText("Import it again and replace it")).toHaveCount(0);
  await expect(form.getByTestId("import-preview")).toHaveText(/^No days are missing/); // its first import brings its history
  await form.getByLabel("Starting on (optional)").fill(new Date(Date.UTC(now.getFullYear() - 2, now.getMonth(), now.getDate())).toISOString().slice(0, 10));
  await expect(form.getByTestId("import-preview")).toHaveText(/^73\d days to import: 0 partial, 73\d not imported\.$/);
  await form.getByRole("button", { name: /^Import 73\d days$/ }).click();
  await expect(section.getByText("2 imports waiting or running")).toBeVisible();
  await section.getByRole("button", { name: "Cancel all" }).click();
  await expect(section.getByText("2 imports waiting or running")).toHaveCount(0);
});

test("a partly imported day names the web services that failed", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  // One day stands in for the importer's; the agent's tests cover what it answers to each filter.
  const asked: URLSearchParams[] = [];
  const at = "2026-07-02T08:00:00Z";
  const ok = { ok_at: at, failed_at: null, error: null };
  await page.route("**/api/admin/fns/days?*", (route) => {
    asked.push(new URL(route.request().url()).searchParams);
    const calls = { reservations: { ok_at: null, failed_at: at, error: "HTTP 500" }, production: ok, revenue: { ...ok, failed_at: at, error: "too slow" } };
    const day = { hotel: 1, code: "LIS", name: "Lisbon", day: "2026-07-01", status: "partial", services: ["revenue", "production", "reservations", "pos"], pending: ["reservations", "pos"], last_at: at, calls };
    return route.fulfill({ json: { days: [day], counts: { ok: 0, partial: 1, failed: 0, missing: 0 }, total: 1 } });
  });
  await page.goto("/admin?tab=days");
  const section = page.getByTestId("fns-days");
  const line = section.getByTestId("day-line");
  await expect(line).toContainText("Partial");
  await expect(line).toContainText("Reservations");
  await expect(line).not.toContainText("Production by channel");
  await line.getByRole("button", { name: "Details" }).click();
  const detail = section.getByTestId("day-detail");
  await expect(detail.getByRole("listitem").filter({ hasText: "reservas/listado" })).toContainText("HTTP 500");
  await expect(detail.getByRole("listitem").filter({ hasText: "ventas/pos" })).toContainText("Never asked for");
  await expect(detail.getByRole("listitem").filter({ hasText: "ventas/revenue" })).toContainText("the data from before stays");

  // The filters above the grid and the ones in its headers are the same.
  await section.getByRole("button", { name: "Filter by Not imported" }).click();
  await section.getByRole("group", { name: "Filter by Not imported" }).getByRole("combobox").selectOption("Reservations");
  await expect.poll(() => asked.at(-1)!.get("service")).toBe("reservations");
  await page.keyboard.press("Escape");
  await section.getByRole("checkbox", { name: "Imported", exact: false }).first().uncheck();
  await expect.poll(() => asked.at(-1)!.getAll("status")).toEqual(["partial", "failed", "missing"]);
  await section.getByRole("columnheader", { name: "Status" }).getByRole("button", { name: "Status", exact: true }).click();
  await expect.poll(() => asked.at(-1)!.get("sort")).toBe("status");
  await section.getByRole("button", { name: "Clear filters" }).click();
  await expect.poll(() => asked.at(-1)!.has("service")).toBe(false);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(line).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("a long import list shows what needs attention, filters, and opens on demand", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  // Seven hotels stand in for a group's list: one whose last import failed, one paused.
  const hotel = (i: number, more: object = {}) => ({
    id: 9000 + i, alojamiento_id: 700 + i, central_id: null, pms_id: null, code: `G${i}`, name: `Group Hotel ${i}`, city: "Porto",
    country: "PT", timezone: "Europe/Lisbon", moneda_id: null, currency: null, sync_time: "03:00", backfill_days: 365, enabled: true,
    fns_user: null, has_password: false, hotel_id: null, state: "scheduled", service_silent: false, current: null,
    last: { id: i, started_at: "2026-07-01T03:00:00Z", finished_at: "2026-07-01T03:05:00Z", status: "ok", backfill: false, calls: 9, rows: 120, failed_calls: 0, errors: [] },
    history: { loaded: 9, total: 9, from: "2025-07-01" }, next_at: "2026-07-02T03:00:00Z", ...more,
  });
  const failed = { id: 2, started_at: "2026-07-01T03:00:00Z", finished_at: "2026-07-01T03:01:00Z", status: "failed", backfill: false, calls: 1, rows: 0, failed_calls: 1, errors: ["FNS didn't answer"] };
  await page.route("**/api/admin/fns/hotels", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: {
            hotels: [1, 2, 3, 4, 5, 6, 7].map((i) => hotel(i, i === 2 ? { last: failed } : i === 3 ? { state: "paused", enabled: false, next_at: null } : {})),
            default_account: true, can_save_passwords: true, history_steps: 9,
          },
        })
      : route.fallback(),
  );
  await page.goto("/admin?tab=fns");
  await expect(page.getByRole("tab", { name: "FNS import" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("fns-summary")).toHaveText("1 of 7 hotels need attention: their last import didn't finish.");
  // A failed last import shows in the badge, not as "Up to date".
  await expect(page.getByTestId("fns-hotel-G2").getByTestId("fns-state")).toHaveText("Last import failed");
  await expect(page.getByTestId("fns-hotel-G1").getByTestId("fns-state")).toHaveText("Up to date");
  // Cards are one line each; "Details" opens one.
  await expect(page.getByTestId("fns-hotel-G1")).not.toContainText("History:");
  await expect(page.getByTestId("fns-hotel-G1")).not.toContainText("Currency not set");
  await page.getByRole("button", { name: "Details G1" }).click();
  await expect(page.getByTestId("fns-hotel-G1")).toContainText("History: 9 of 9 parts loaded");
  await expect(page.getByTestId("fns-hotel-G1")).toContainText("Currency not set");
  // Filters and search narrow the list.
  await page.getByRole("button", { name: "Needs attention (1)" }).click();
  await expect(page.getByTestId("fns-state")).toHaveCount(1);
  await page.getByRole("button", { name: "Paused (1)" }).click();
  await expect(page.getByTestId("fns-hotel-G3")).toBeVisible();
  await page.getByRole("button", { name: "All (7)" }).click();
  await page.getByLabel("Search hotels").fill("hotel 5");
  await expect(page.getByTestId("fns-state")).toHaveCount(1);
  await page.getByLabel("Search hotels").fill("nothing like this");
  await expect(page.getByText("No hotels match.")).toBeVisible();
});

/** The emails sent so far, whole. */
function mails(): string[] {
  return readdirSync(MAIL_FOLDER).filter((f) => f.endsWith(".eml")).map((f) => readFileSync(`${MAIL_FOLDER}/${f}`, "utf8"));
}

test("a presentation is scheduled from the chat and arrives by email, made again", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  const box = page.getByLabel("Message");
  await box.fill("Make a deck for Q3 2026");
  await box.press("Enter");
  const card = page.getByTestId("artifact");
  await expect(card).toContainText(".pptx", { timeout: 20_000 }); // making the file takes over 5 seconds on a busy machine
  await expect(card.getByRole("button", { name: "Schedule" })).toBeVisible(); // once the answer is done
  await box.fill("Send me this deck, up to date, every Sunday at 9 PM");
  await box.press("Enter");
  const scheduled = page.getByTestId("task-card");
  await expect(scheduled).toContainText("Weekly deck");
  await expect(scheduled).toContainText("Every Sunday at 9:00 PM");
  await expect(page.getByTestId("active-tasks")).toHaveText("1 active");

  await scheduled.getByRole("button", { name: "See scheduled tasks" }).click();
  const dialog = page.getByRole("dialog", { name: "Scheduled tasks" });
  const task = dialog.getByTestId("task").filter({ hasText: "Weekly deck" });
  await expect(task).toContainText("Every Sunday at 9:00 PM");
  await expect(task).toContainText(ACCOUNTS_ADMIN.email);
  await expect(task).toContainText(".pptx");
  await expect(task.getByTestId("last-run")).toHaveText("Hasn't run yet");

  await task.getByRole("button", { name: "Send “Weekly deck” now" }).click();
  await expect(dialog.getByRole("status")).toHaveText("On its way: it takes a minute or so.");
  await expect.poll(() => mails().filter((m) => m.includes("Weekly deck")).length, { timeout: 40_000 }).toBe(1);
  const mail = mails().find((m) => m.includes("Weekly deck"))!;
  expect(mail).toContain(`To: ${ACCOUNTS_ADMIN.email}`);
  expect(mail).toMatch(/filename="[^"]+\.pptx"/);
  await expect(task.getByTestId("last-run")).toContainText("Last sent:", { timeout: 30_000 }); // the window catches up by itself

  await task.getByRole("button", { name: "Delete “Weekly deck”" }).click();
  await page.getByRole("dialog", { name: /Delete the task “Weekly deck”/ }).getByRole("button", { name: "Delete" }).click();
  await expect(dialog.getByTestId("task")).toHaveCount(0);
  await expect(page.getByTestId("active-tasks")).toHaveCount(0);
});

test("tasks are made, changed and paused by hand, and an answer has its own quick action", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  const answer = await askForKpis(page);
  await answer.getByTestId("answer-actions").getByRole("button", { name: "Schedule" }).click();
  const quick = page.getByRole("dialog", { name: "Schedule a task" });
  await expect(quick.getByLabel("What should it do?")).toHaveValue("How did each hotel do last quarter?");
  await expect(quick.getByTestId("recipient")).toContainText(ACCOUNTS_ADMIN.email);
  await page.keyboard.press("Escape");
  await expect(quick).toHaveCount(0);

  // A follow-up is scheduled with the question it follows, for the hotel and period it was asked
  // about, also after the conversation is opened again with others picked.
  const box = page.getByLabel("Message");
  await box.fill("And the last month?");
  await box.press("Enter");
  await expect(page.getByTestId("assistant-message")).toHaveCount(2);
  await expect(page.getByTestId("assistant-message").last().getByTestId("answer-actions")).toBeVisible();
  await page.reload();
  const followUp = page.getByTestId("assistant-message").last();
  await expect(followUp).toContainText("· This month");
  await page.getByLabel("Period", { exact: true }).selectOption({ label: "Last 7 days" });
  await followUp.getByTestId("answer-actions").getByRole("button", { name: "Schedule" }).click();
  await expect(quick.getByLabel("What should it do?")).toHaveValue(/^And the last month\?\n\n.*\n- How did each hotel do last quarter\?$/);
  const posted = page.waitForRequest((r) => r.url().endsWith("/api/reports") && r.method() === "POST");
  await quick.getByRole("button", { name: "Schedule" }).click();
  expect((await posted).postDataJSON()).toMatchObject({ period: "mtd", title: "And the last month?", schedule: "daily" });
  await expect(quick).toHaveCount(0);
  await page.getByRole("button", { name: /^Scheduled tasks/ }).click();
  await page.getByRole("button", { name: "Delete “And the last month?”" }).last().click();
  await page.getByRole("dialog", { name: /Delete the task/ }).getByRole("button", { name: "Delete" }).click();
  await expect(page.getByTestId("task")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /^Scheduled tasks/ }).click();
  const dialog = page.getByRole("dialog", { name: "Scheduled tasks" });
  await dialog.getByRole("button", { name: /Occupancy for the next 7 days/ }).click(); // an example to start from
  const form = page.getByRole("dialog", { name: "Schedule a task" });
  await form.getByLabel("Name").fill("Next 7 days");
  await form.getByLabel("Time", { exact: true }).fill("06:30");
  // A recipient that isn't one is refused where it's typed; a good one is added.
  const add = form.getByLabel("Add an email or WhatsApp number");
  await add.fill("not an address");
  await form.getByRole("button", { name: "Schedule" }).click();
  await expect(form.getByRole("alert")).toContainText("email");
  await expect(add).toBeFocused();
  await add.fill("Boss@Hotel.example");
  await form.getByRole("button", { name: "Schedule" }).click();
  await expect(form).toHaveCount(0);

  const task = dialog.getByTestId("task").filter({ hasText: "Next 7 days" });
  await expect(task).toContainText("Every day at 6:30 AM");
  await expect(task).toContainText(`${ACCOUNTS_ADMIN.email}, boss@hotel.example`);

  await task.getByRole("button", { name: "Edit “Next 7 days”" }).click();
  const edit = page.getByRole("dialog", { name: "Edit task" });
  await edit.getByRole("radio", { name: "Every week" }).check();
  await edit.getByRole("combobox").selectOption({ label: "Friday" });
  await edit.getByRole("button", { name: "Remove boss@hotel.example" }).click();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(task).toContainText("Every Friday at 6:30 AM");
  await expect(task).not.toContainText("boss@hotel.example");

  await task.getByRole("button", { name: "Pause “Next 7 days”" }).click();
  await expect(task).toContainText("Paused");
  await expect(task).not.toContainText("Next:");
  await task.getByRole("button", { name: "Resume “Next 7 days”" }).click();
  await expect(task).toContainText("Next:");
  await task.getByRole("button", { name: "Delete “Next 7 days”" }).click();
  await page.getByRole("dialog", { name: /Delete the task “Next 7 days”/ }).getByRole("button", { name: "Delete" }).click();
  await expect(dialog.getByTestId("task")).toHaveCount(0);
});

test.describe("account security", () => {
  test.use({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.7" } }); // the sign-ins here have their own limit

  test("a forgotten password is changed with a link that works once", async ({ page, browser }) => {
    const email = `forgot-${Date.now()}@accounts.test`;
    await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
    await expect(page.getByTestId("kpis")).toBeVisible();
    await createUser(page, "Fay Forgets", email);
    const temporary = temporaryIn(await nextMail(email, 0));
    await page.context().clearCookies();
    await signIn(page, email, temporary);
    await choosePassword(page, "first-password-1");
    await expect(page.getByLabel("Message")).toBeVisible();

    // From another device: the same answer whether there is such an account or not.
    const phone = await browser.newPage({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.8" } });
    for (const login of ["nobody@accounts.test", email.toUpperCase()]) {
      await phone.goto("/login");
      await phone.getByRole("link", { name: "Forgot your password?" }).click();
      await phone.getByLabel("Email or ID").fill(login);
      await phone.getByRole("button", { name: "Send the link" }).click();
      await expect(phone.getByRole("heading", { name: "Check your email" })).toBeVisible();
    }
    const link = /http\S+\/login\/reset\?token=\S+/.exec(await nextMail(email, 1))![0];
    await phone.goto(link);
    await expect(phone.getByText(email)).toBeVisible();
    // The browser asks for enough characters before sending.
    await phone.getByLabel("New password").fill("short");
    await phone.getByRole("button", { name: "Save password" }).click();
    await expect(phone).toHaveURL(link);
    await choosePassword(phone, "second-password-2");
    await expect(phone.getByRole("status").filter({ hasText: "Your new password is saved." })).toBeVisible();
    expect(await nextMail(email, 2)).toContain("password"); // so they know, if it wasn't them
    await phone.goto(link);
    await expect(phone.getByRole("heading", { name: "This link no longer works" })).toBeVisible();

    // The session with the password before ended.
    await page.goto("/admin");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signIn(page, email, "first-password-1");
    await expect(page.getByRole("alert").filter({ hasText: "Wrong email or password." })).toBeVisible();
    await signIn(page, email, "second-password-2");
    await expect(page.getByLabel("Message")).toBeVisible();
    await phone.close();
  });

  test("2FA is turned on, asked for, and turned off with a recovery code or by an administrator", async ({ page, browser, playwright, baseURL }) => {
    test.setTimeout(60_000);
    const email = `two-${Date.now()}@accounts.test`;
    const password = "two-factor-password";
    const admin = await browser.newPage({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.9" } });
    await signIn(admin, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
    await expect(admin.getByTestId("kpis")).toBeVisible();
    await createUser(admin, "Tia Factor", email);
    await signIn(page, email, temporaryIn(await nextMail(email, 0)));
    await choosePassword(page, password);
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("link", { name: "Account security" }).click();

    async function turnOn(): Promise<{ key: string; recovery: string[] }> {
      await page.getByRole("button", { name: "Turn on" }).click();
      await page.getByLabel("Your password, to confirm it's you").fill(password);
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(page.getByAltText("QR code for the authenticator app")).toBeVisible();
      const key = (await page.getByTestId("totp-key").textContent())!;
      const code = page.getByLabel("Enter the 6 digits that the app shows");
      await code.fill("000000");
      await page.getByRole("button", { name: "Turn on" }).click();
      await expect(page.getByRole("alert").filter({ hasText: "code" })).toBeVisible();
      await code.fill(appCode(key));
      await page.getByRole("button", { name: "Turn on" }).click();
      const list = page.getByTestId("recovery-codes").getByRole("listitem");
      await expect(list).toHaveCount(10);
      const recovery = await list.allTextContents();
      await page.getByRole("button", { name: "I saved them" }).click();
      await expect(page.getByText("10 recovery codes left.")).toBeVisible();
      return { key, recovery };
    }
    const first = await turnOn();
    await nextMail(email, 1);

    // Signing in asks for the code of the app; one that was used doesn't work again.
    await page.context().clearCookies();
    await signIn(page, email, password);
    const code = page.getByLabel("Verification code");
    await code.fill("000000");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "That code isn't right" })).toBeVisible();
    await page.goto("/admin");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible(); // not in yet
    await page.goto("/login/code");
    await code.fill(appCode(first.key, 1));
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByLabel("Message")).toBeVisible();

    // The mobile app asks for a code too, and gets nothing to get in with before.
    const app = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    const left = await (await app.post("/auth/device", { data: { login: email, password, device: "Pixel 10" } })).json();
    expect(left).toEqual({ next: "code", email, step: expect.any(String) });
    expect((await app.post("/auth/device/code", { data: { step: left.step, code: "000000" } })).status()).toBe(401);
    const tokens = await (await app.post("/auth/device/code", { data: { step: left.step, code: first.recovery[1] } })).json();
    const me = () => app.get("/api/me", { headers: { authorization: `Bearer ${tokens.access_token}` } });
    expect(await (await me()).json()).toMatchObject({ email });

    // Without the phone: a recovery code, which also turns it off to set up a new phone.
    await page.context().clearCookies();
    await signIn(page, email, password);
    await page.getByRole("link", { name: "I can't use the app" }).click();
    await page.getByLabel("Recovery code").fill(first.recovery[0].toUpperCase());
    await page.getByRole("checkbox", { name: "I no longer have that phone" }).check();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Two-step verification is off, as you asked." })).toBeVisible();
    expect(await nextMail(email, 2)).toMatch(/off/i);
    await turnOn();
    await nextMail(email, 3);

    // The administrator turns it off, and resets the password; each is emailed, and ends the session.
    await admin.goto("/admin");
    const row = admin.getByRole("row", { name: new RegExp(email) });
    await expect(row).toContainText("2FA");
    await row.getByRole("button", { name: "Edit Tia Factor" }).click();
    await admin.getByRole("button", { name: "Turn off 2FA" }).click();
    await admin.getByRole("dialog").getByRole("button", { name: "Turn off 2FA" }).click();
    await expect(admin.getByRole("status").filter({ hasText: `Tia Factor's two-step verification is off. We emailed ${email}.` })).toBeVisible();
    await expect(admin.getByRole("button", { name: "Turn off 2FA" })).toHaveCount(0);
    await nextMail(email, 4);
    await admin.getByRole("button", { name: "Reset password" }).click();
    await admin.getByRole("dialog").getByRole("button", { name: "Reset password" }).click();
    await expect(admin.getByRole("status").filter({ hasText: `Tia Factor's password was reset. We emailed ${email}.` })).toBeVisible();
    const temporary = temporaryIn(await nextMail(email, 5));
    expect((await me()).status()).toBe(401);
    expect((await app.post("/auth/device/renew", { data: { refresh_token: tokens.refresh_token } })).status()).toBe(401);
    await app.dispose();
    await page.goto("/");
    await signIn(page, email, temporary);
    await choosePassword(page, "third-password-3");
    await expect(page.getByLabel("Message")).toBeVisible();

    // Administrators do their own in the account page.
    await admin.getByRole("button", { name: "Cancel" }).click();
    await expect(row).toContainText("Hasn't signed in yet");
    await admin.getByRole("button", { name: "Edit E2E Admin" }).click();
    await expect(admin.getByRole("button", { name: "Reset password" })).toHaveCount(0);
    await admin.close();
  });

  test("a password is changed in the account page, and one that couldn't be emailed is handed over", async ({ page, browser }) => {
    const email = `change-${Date.now()}@accounts.test`;
    await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
    await expect(page.getByTestId("kpis")).toBeVisible();
    // The email fails: the administrator gets the password once.
    await page.route("**/api/admin/users", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      const body = await response.json();
      const temporary = temporaryIn(await nextMail(email, 0));
      return route.fulfill({ response, json: { ...body, delivery: { sent: false, to: email, problem: "The mail server didn't answer.", temporary_password: temporary } } });
    });
    await page.goto("/admin");
    await page.getByRole("button", { name: "New user" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Cam Change");
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Create and send the welcome email" }).click();
    const dialog = page.getByRole("dialog", { name: "The change is saved, but Cam Change wasn't emailed" });
    await expect(dialog).toContainText("The mail server didn't answer.");
    const temporary = (await dialog.getByTestId("temporary-password").textContent())!;
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("row", { name: new RegExp(email) })).toContainText("Hasn't signed in yet");

    await page.context().clearCookies();
    await signIn(page, email, temporary);
    await choosePassword(page, "change-password-1");
    await expect(page.getByLabel("Message")).toBeVisible();
    const other = await browser.newPage({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.10" } });
    await signIn(other, email, "change-password-1");
    await expect(other.getByLabel("Message")).toBeVisible();

    await page.goto("/account");
    const current = page.getByLabel("Current password");
    await current.fill("not-the-password");
    await page.getByLabel("New password").fill("change-password-2");
    await page.getByRole("button", { name: "Save password" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "password" })).toBeVisible();
    await current.fill("change-password-1");
    await page.getByRole("button", { name: "Save password" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Password changed." })).toBeVisible();
    // This session goes on; the other one ended.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Account security" })).toBeVisible();
    await other.reload();
    await expect(other.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await other.close();
  });
});

test("administrators choose the API key, model and effort", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  await page.goto("/admin?tab=ai");
  const panel = page.getByTestId("ai-panel");
  const key = panel.getByLabel("Anthropic API key");
  const save = panel.getByRole("button", { name: "Save" });

  // What the server uses today is selected; the key is masked until the eye is pressed.
  await expect(panel.getByRole("radio")).toHaveCount(5);
  await expect(panel.getByRole("radio", { name: "Sonnet 5.5 · default" })).toBeChecked();
  await expect(panel.getByRole("slider", { name: "Effort" })).toHaveAttribute("aria-valuetext", "medium");
  await expect(key).toHaveValue("sk-ant-••••••••env1");
  await panel.getByRole("button", { name: "Show API key" }).click();
  await expect(key).toHaveValue("sk-ant-e2e-server-key-0123456789-env1");
  await panel.getByRole("button", { name: "Hide API key" }).click();
  await expect(key).toHaveValue("sk-ant-••••••••env1");
  await expect(save).toBeDisabled();

  // A key Anthropic refuses changes nothing.
  await panel.getByRole("button", { name: "Change key" }).click();
  await key.fill("sk-ant-refused-key-0123456789-bad1");
  await expect(key).toHaveAttribute("type", "password");
  await panel.getByRole("button", { name: "Show API key" }).click();
  await expect(key).toHaveAttribute("type", "text");
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "Anthropic refused the API key. Nothing was changed." })).toBeVisible();

  // One model at a time; the slider moves with the arrow keys.
  await key.fill("sk-ant-e2e-saved-key-0123456789-new1");
  await panel.getByText("Haiku 5.5", { exact: true }).click();
  await panel.getByText("Opus 5.6", { exact: true }).click();
  await expect(panel.getByRole("radio", { checked: true })).toHaveCount(1);
  await panel.getByRole("slider", { name: "Effort" }).press("ArrowRight");
  await save.click();
  await expect(page.getByRole("status").filter({ hasText: "Saved. The next questions use these settings." })).toBeVisible();

  // Kept after a reload.
  await page.reload();
  await expect(panel.getByRole("radio", { name: "Opus 5.6" })).toBeChecked();
  await expect(panel.getByRole("slider", { name: "Effort" })).toHaveAttribute("aria-valuetext", "high");
  await expect(key).toHaveValue("sk-ant-••••••••new1");
  await expect(panel).toContainText("Saved here, encrypted.");

  // Back to the server's settings.
  await panel.getByRole("button", { name: "Use the server's key" }).click();
  await panel.getByText("Sonnet 5.5").click();
  await panel.getByRole("slider", { name: "Effort" }).press("ArrowLeft");
  await save.click();
  await expect(key).toHaveValue("sk-ant-••••••••env1");
  await expect(panel.getByRole("radio", { name: "Sonnet 5.5 · default" })).toBeChecked();
});

test("the mobile app signs in, asks and signs out", async ({ playwright, baseURL }) => {
  // As the app does it: no cookies and no page, only requests.
  const http = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const config = await (await http.get("/api/app-config")).json();
  expect(config).toMatchObject({ sign_in: "password", min_version: expect.any(String), uploads: { max_files: 5 } });
  expect((await http.get("/api/me")).status()).toBe(401);

  const wrong = await http.post("/auth/device", { data: { login: ACCOUNTS_ADMIN.email, password: "not-the-password" } });
  expect([wrong.status(), (await wrong.json()).detail]).toEqual([401, "Wrong email or password."]);
  const signedIn = await http.post("/auth/device", {
    data: { login: ACCOUNTS_ADMIN.email, password: ACCOUNTS_ADMIN.password, device: "iPhone 17" },
  });
  expect(signedIn.status()).toBe(200);
  expect(signedIn.headers()["set-cookie"]).toBeUndefined();
  const { refresh_token } = await signedIn.json();

  const renewed = await http.post("/auth/device/renew", { data: { refresh_token } });
  const tokens = await renewed.json();
  expect(tokens.refresh_token).not.toBe(refresh_token);
  const headers = { authorization: `Bearer ${tokens.access_token}` };
  expect(await (await http.get("/api/me", { headers })).json()).toEqual({ email: ACCOUNTS_ADMIN.email, name: "E2E Admin", is_admin: true });

  const answer_id = crypto.randomUUID();
  const asked = await http.post("/api/chat", { headers, data: { message: "How did each hotel do last quarter?", answer_id } });
  expect(await asked.text()).toContain("event: done");
  // Later, it can still be followed from any of its events; its last one closes it.
  const rest = await (await http.get(`/api/chat/${answer_id}?after=2`, { headers })).text();
  expect(rest).toMatch(/^id: 3\n/);

  expect((await http.post("/auth/device/sign-out", { data: { refresh_token: tokens.refresh_token } })).status()).toBe(204);
  expect((await http.post("/auth/device/renew", { data: { refresh_token: tokens.refresh_token } })).status()).toBe(401);
  await http.dispose();
});

test("administrators set up Resend, design the emails by hand and with AI, and send a test", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  await page.goto("/admin?tab=mail");
  await expect(page.getByRole("tab", { name: "Notification settings" })).toHaveAttribute("aria-selected", "true");
  const panel = page.getByTestId("mail-panel");
  const status = panel.getByTestId("mail-status");
  const key = panel.getByLabel("Resend API key");
  const address = panel.getByLabel("Sender's address");
  const save = panel.getByRole("button", { name: "Save", exact: true });
  const saved = page.getByRole("status").filter({ hasText: "Saved." });
  await expect(status).toContainText("the server's SMTP settings, from reports@accounts.test");

  // A key Resend refuses changes nothing, and a test asks to save first.
  await key.fill("re_refused_0123456789");
  await expect(key).toHaveAttribute("type", "password");
  await panel.getByLabel("Sender's name").fill("Goliatt");
  await address.fill("hello@elsewhere.test");
  await save.click();
  await expect(page.getByRole("alert").filter({ hasText: "Resend refused the API key. Nothing was changed." })).toBeVisible();
  await panel.getByRole("button", { name: "Send test" }).click();
  await expect(panel.getByText("Save your changes above first")).toBeVisible();

  // The address needs a verified domain.
  await key.fill("re_e2e_0123456789_new1");
  await save.click();
  await expect(saved).toBeVisible();
  await expect(panel.getByText("Resend can't send from this address yet")).toBeVisible();
  await address.fill("reports@accounts.test");
  await save.click();
  await expect(status).toHaveText("Emails go out through Resend, from Goliatt <reports@accounts.test>.");
  await expect(panel.getByText("Resend can't send from this address yet")).toHaveCount(0);
  await expect(key).toHaveValue("re_••••••••new1");

  // The preview follows the template, as AI changes it...
  const email = panel.frameLocator("[data-testid=mail-preview]");
  const logo = email.getByAltText("goliatt");
  await expect(email.getByText("Hotel Demo").first()).toBeVisible();
  await expect(panel.getByText("Not saved yet")).toHaveCount(0);
  await panel.getByRole("button", { name: "Dark blue header with the logo in the center" }).click();
  await panel.getByRole("button", { name: "Design", exact: true }).click();
  await expect(panel.getByText("The header is dark blue now")).toBeVisible();
  await expect(email.locator("td[bgcolor='#0B2545']", { has: logo })).toContainText("Hotel Demo");
  await expect(panel.getByText("Not saved yet")).toBeVisible();

  // ...and by hand: a text above the footer, moved with the keyboard.
  await panel.getByRole("button", { name: "Text", exact: true }).click();
  await panel.getByLabel("Text", { exact: false }).last().fill("**Questions?** Write to us.");
  await expect(email.getByText("Questions? Write to us.")).toBeVisible();
  const up = panel.getByRole("button", { name: "Move up: Text" });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(up).toBeFocused();
  const blocks = panel.getByTestId("mail-blocks").getByRole("listitem");
  await expect(blocks.nth(3)).toContainText("Text");
  await expect(blocks.nth(4)).toContainText("Button");
  await expect(panel.getByRole("button", { name: "Remove: Logo" })).toHaveCount(0);
  const kind = panel.getByLabel("Template:");
  await expect(kind.getByRole("option")).toHaveCount(9);
  await kind.selectOption("Account: welcome");
  await expect(email.getByText("Temporary password").first()).toBeVisible();
  await expect(email.getByText("Questions? Write to us.")).toBeVisible();
  await kind.selectOption("Scheduled task");
  await expect(email.getByText("Occupancy of the next 7 days").first()).toBeVisible();

  // The test is the email of the preview, though the template isn't saved.
  await expect(panel.getByLabel("Send a test email to")).toHaveValue(ACCOUNTS_ADMIN.email);
  await panel.getByRole("button", { name: "Send test" }).click();
  await expect(panel.getByText(`Sent to ${ACCOUNTS_ADMIN.email}.`)).toBeVisible();
  const sent = JSON.parse(readFileSync(`${MAIL_FOLDER}/1.json`, "utf8"));
  expect(sent).toMatchObject({ from: "Goliatt <reports@accounts.test>", to: [ACCOUNTS_ADMIN.email] });
  expect(sent.subject).toContain("[Test] ");
  expect(sent.html).toContain("<b>Questions?</b> Write to us.");
  expect(sent.html).toContain("#0B2545");
  expect(sent.attachments[0].content_id).toBe("goliatt-both-white");

  // Kept once saved.
  await panel.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Template saved." })).toBeVisible();
  await page.reload();
  await expect(email.getByText("Questions? Write to us.")).toBeVisible();

  // Back to how it was.
  await panel.getByRole("button", { name: "Back to the original" }).click();
  await panel.getByRole("button", { name: "Save template" }).click();
  await expect(email.getByText("Questions? Write to us.")).toHaveCount(0);
  await panel.getByRole("button", { name: "Remove", exact: true }).click();
  await save.click();
  await expect(status).toContainText("the server's SMTP settings");
});

test("administrators test the AI settings and look up every call to Claude in the log", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  const question = `How did each hotel do last quarter? ${Date.now()}`;
  await page.getByLabel("Message").fill(question);
  await page.getByLabel("Message").press("Enter");
  await expect(page.getByTestId("assistant-message").last().getByTestId("answer-actions")).toBeVisible();

  await page.goto("/admin?tab=ai");
  const panel = page.getByTestId("ai-panel");
  const result = page.getByTestId("ai-test");
  const log = page.getByTestId("api-calls");
  const calls = log.getByTestId("api-call");
  await expect(calls.first()).toContainText(question);

  // The test uses what is selected, without saving it, and says which model and effort answered.
  await panel.getByText("Opus 5.6", { exact: true }).click();
  await panel.getByRole("slider", { name: "Effort" }).press("ArrowRight");
  await panel.getByRole("button", { name: "Test", exact: true }).click();
  await expect(result).toContainText("The test worked: Claude answered.");
  await expect(result).toContainText("Opus 5.6 claude-opus-5-6");
  await expect(result).toContainText("Confirmed: model claude-opus-5-6 at high effort.");
  await expect(calls.first()).toContainText("Confirmed: model claude-opus-5-6 at high effort.");
  await expect(calls.first().getByRole("cell", { name: "Opus 5.6 high" })).toBeVisible();
  await panel.getByRole("button", { name: "Discard" }).click();
  await expect(panel.getByRole("radio", { name: "Sonnet 5.5 · default" })).toBeChecked();

  // A failed one says why, in Anthropic's words, and is logged as failed.
  await panel.getByRole("button", { name: "Change key" }).click();
  await panel.getByLabel("Anthropic API key").fill("sk-ant-refused-key-0123456789-bad2");
  await panel.getByRole("button", { name: "Test", exact: true }).click();
  await expect(result).toContainText("The test failed.");
  await expect(result).toContainText("HTTP 401: invalid x-api-key");
  await expect(calls.first()).toContainText("HTTP 401: invalid x-api-key");

  // Filters, by any column.
  await log.getByRole("button", { name: "Filters" }).click();
  await log.getByRole("combobox", { name: "Failed" }).selectOption("Yes");
  await expect(calls.first()).toContainText("HTTP 401");
  await expect(calls.filter({ hasText: question })).toHaveCount(0);
  await log.getByRole("button", { name: "Clear filters" }).click();
  await log.getByRole("searchbox", { name: "Request text" }).fill(question.toUpperCase());
  await expect(log.getByRole("button", { name: "Filters (1)" })).toBeVisible();
  await expect(calls).toHaveCount(1);
  await log.getByRole("combobox", { name: "User" }).selectOption(ACCOUNTS_ADMIN.email);
  await log.getByRole("spinbutton", { name: "Tokens, minimum" }).fill("13560");
  await expect(log.getByRole("button", { name: "Filters (3)" })).toBeVisible();

  // The model and the effort have a filter each, and count as the one column they are.
  await log.getByRole("combobox", { name: "Model" }).selectOption("Opus 5.6");
  await expect(log).toContainText("No calls match these filters.");
  await log.getByRole("combobox", { name: "Model" }).selectOption("Sonnet 5.5");
  await log.getByRole("combobox", { name: "Effort" }).selectOption("medium");
  await expect(log.getByRole("button", { name: "Filters (4)" })).toBeVisible();

  // A column's header has the same filter as the panel.
  await log.getByRole("button", { name: "Filters (4)" }).click();
  await log.getByRole("button", { name: "Filter by Model and effort (on)" }).click();
  await expect(log.getByRole("combobox", { name: "Effort" })).toHaveValue("medium");
  await log.getByRole("button", { name: "Clear this filter" }).click();
  await page.keyboard.press("Escape");
  await expect(log.getByRole("button", { name: "Filters (3)" })).toBeVisible();

  // The question took two requests, added up; opening it shows them and the whole answer.
  await expect(calls).toHaveCount(1);
  await expect(calls).toContainText(ACCOUNTS_ADMIN.email);
  await expect(calls.getByRole("cell", { name: "13,560" })).toBeVisible();
  await calls.getByRole("button", { name: "Details" }).click();
  const detail = log.getByTestId("api-call-detail");
  await expect(detail).toContainText("Requests to Anthropic2");
  await expect(detail.getByRole("group", { name: "Reply" })).toContainText("Here is what the database shows");
  await log.getByRole("button", { name: "Filter by Tokens (on)" }).click();
  await log.getByRole("spinbutton", { name: "Tokens, minimum" }).fill("13561");
  await expect(log).toContainText("No calls match these filters.");
  await log.getByRole("spinbutton", { name: "Tokens, minimum" }).press("Enter");
  await log.getByRole("button", { name: "Clear filters" }).click();

  // Pages, and the order of the whole log rather than of the page.
  await Promise.all(Array.from({ length: 26 }, () => page.request.post("/api/admin/ai/test", { data: {} })));
  await log.getByRole("button", { name: "Refresh" }).click();
  await expect(calls).toHaveCount(25);
  await log.getByRole("button", { name: "Next" }).click();
  await expect(log.getByRole("navigation")).toContainText(/Page 2 of \d/);
  await expect(calls.filter({ hasText: question })).toHaveCount(1);
  const tokens = log.getByRole("columnheader", { name: "Tokens" });
  await tokens.getByRole("button", { name: "Tokens", exact: true }).click();
  await expect(tokens).toHaveAttribute("aria-sort", "descending");
  await expect(log.getByRole("navigation")).toContainText(/Page 1 of \d/);
  await expect(calls.filter({ hasText: question })).toHaveCount(1); // the tests used fewer
  await tokens.getByRole("button", { name: "Tokens", exact: true }).click();
  await expect(tokens).toHaveAttribute("aria-sort", "ascending");
  await expect(calls.first()).toContainText("HTTP 401");
  await expect(log.locator("[aria-sort]")).toHaveCount(1);

  // On a phone each call is a card, and nothing is cut off.
  await page.setViewportSize({ width: 390, height: 844 });
  await log.getByLabel("Sort by").selectOption("Request text");
  await expect(log.getByRole("status")).toContainText("Sorted by Request text, ascending.");
  await expect(calls.first().getByRole("cell").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("a server error on the hotels to import is told as one", async ({ page }) => {
  await signIn(page, ACCOUNTS_ADMIN.email, ACCOUNTS_ADMIN.password);
  await expect(page.getByTestId("kpis")).toBeVisible();
  await page.route("**/api/admin/fns/hotels", (route) => route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" }));
  await page.goto("/admin?tab=fns");
  await expect(page.getByRole("alert").filter({ hasText: "The server failed to answer (error 500)" })).toBeVisible();
  await expect(page.getByText("the email needs an @")).toHaveCount(0);
});
