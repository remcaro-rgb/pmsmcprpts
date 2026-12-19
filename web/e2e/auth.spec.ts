import { expect, test, type Page } from "@playwright/test";

// Runs against the instance with sign-in on (WEB_AUTH=oidc) and the test identity provider,
// which signs in as whatever email is typed. Only ann@ and bob@hotel.example are on the allowlist.

async function signInAs(page: Page, email: string) {
  await expect(page.getByRole("heading", { name: "Test provider" })).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Continue" }).click();
}

test("signs in through the provider, chats, and signs out", async ({ page }) => {
  await page.goto("/");
  await signInAs(page, "ann@hotel.example");

  await expect(page.getByText("ann@hotel.example")).toBeVisible();
  await expect(page.getByTestId("kpis")).toBeVisible(); // interactive
  const box = page.getByLabel("Message");
  await box.fill("How is occupancy?");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  // Token counts are for administrators.
  await expect(page.getByTestId("assistant-message")).not.toContainText("tokens in");

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "You're signed out" })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Test provider" })).toBeVisible();
});

test("returns to the page that asked for sign-in", async ({ page }) => {
  await page.goto("/?from=link");
  await signInAs(page, "Ann@Hotel.example");
  await expect(page).toHaveURL(/\/\?from=link$/);
});

test("refuses accounts that are not on the allowlist", async ({ page }) => {
  await page.goto("/");
  await signInAs(page, "mallory@elsewhere.example");
  await expect(page.getByRole("heading", { name: "Access not allowed" })).toBeVisible();
  await expect(page.getByText("mallory@elsewhere.example is not allowed")).toBeVisible();
});

test("the API needs a session, and an identity header from the browser is ignored", async ({ request }) => {
  const anonymous = await request.post("/api/chat", {
    data: { message: "hi" },
    headers: { "x-pms-user": "ann@hotel.example" },
  });
  expect(anonymous.status()).toBe(401);
  expect(await anonymous.json()).toEqual({ detail: "Sign in to continue." });

  const forged = await request.post("/api/chat", {
    data: { message: "hi" },
    headers: { cookie: "pms_session=not-a-real-session" },
  });
  expect(forged.status()).toBe(401);

  const spanish = await request.post("/api/chat", { data: { message: "hola" }, headers: { "accept-language": "es-AR,es;q=0.9" } });
  expect(await spanish.json()).toEqual({ detail: "Inicia sesión para continuar." });
});

test("the app icon and manifest load without signing in", async ({ request }) => {
  // Phones fetch them without the sign-in cookie when the site is added to the home screen.
  for (const path of ["/manifest.webmanifest", "/apple-icon.png", "/icon.svg", "/icons/icon-192.png", "/icons/icon-512.png"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(200);
  }
  expect((await request.get("/", { maxRedirects: 0 })).status()).toBe(307); // the site still needs it
});

test("a callback without a pending sign-in asks to start again", async ({ page }) => {
  await page.goto("/auth/callback?code=abc&state=xyz");
  await expect(page.getByRole("heading", { name: "Sign-in expired" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in again" })).toBeVisible();
});

test("each person sees only their own conversations", async ({ page }) => {
  await page.goto("/");
  await signInAs(page, "ann@hotel.example");
  await expect(page.getByTestId("kpis")).toBeVisible(); // interactive
  const box = page.getByLabel("Message");
  await box.fill("Ann's private question about occupancy");
  await box.press("Enter");
  await expect(page.getByTestId("answer-actions")).toBeVisible();
  // Token counts are for administrators.
  await expect(page.getByTestId("assistant-message")).not.toContainText("tokens in");
  const sidebar = page.getByRole("complementary", { name: "Conversations" });
  await expect(sidebar.getByRole("button", { name: /^Ann's private question/ })).toBeVisible();
  const annUrl = page.url();

  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto(annUrl);
  await signInAs(page, "bob@hotel.example");
  await expect(page.getByText("bob@hotel.example")).toBeVisible();
  await expect(sidebar).toContainText("Your conversations will appear here.");
  await expect(page.getByText("What would you like to know?")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
});
