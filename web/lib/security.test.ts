import { afterEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN_HEADER, agentHeaders, relay } from "./agent";
import { authConfig } from "./auth";

describe("web security remediations", () => {
  const prevToken = process.env.AGENT_SERVICE_TOKEN;

  afterEach(() => {
    if (prevToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = prevToken;
  });

  it("attaches X-Agent-Token when AGENT_SERVICE_TOKEN is configured (SEC-01)", () => {
    process.env.AGENT_SERVICE_TOKEN = "s".repeat(64);
    const from = new Headers({ "x-pms-user": "ann@hotel.example", "x-pms-session": "7.2", cookie: "pms_session=x" });
    const headers = agentHeaders(from, { "content-type": "application/json" });
    expect(headers[AGENT_TOKEN_HEADER]).toBe("s".repeat(64));
    expect(headers["x-pms-user"]).toBe("ann@hotel.example");
    expect(headers["x-pms-session"]).toBe("7.2");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers).not.toHaveProperty("cookie");
  });

  it("rejects non-JSON Content-Type and oversized bodies in relay() (SEC-10)", async () => {
    const badCt = new Request("http://localhost:5050/api/prefs", {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: '{"digest":true}',
    });
    const r415 = await relay(badCt, "/api/prefs", "PUT", '{"digest":true}');
    expect(r415.status).toBe(415);

    const big = "x".repeat(20_000);
    const tooBig = new Request("http://localhost:5050/api/prefs", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: big,
    });
    const r413 = await relay(tooBig, "/api/prefs", "PUT", big);
    expect(r413.status).toBe(413);
  });

  it("defaults OIDC authConfig to fail-closed email verification (SEC-05)", () => {
    const cfg = authConfig({
      WEB_AUTH: "oidc",
      PMS_OIDC_ISSUER: "https://accounts.example.com",
      PMS_OIDC_CLIENT_ID: "cid",
      PMS_OIDC_CLIENT_SECRET: "csec",
      WEB_PUBLIC_URL: "https://pms.example.com",
      WEB_SESSION_SECRET: "x".repeat(32),
      PMS_ALLOWED_DOMAINS: "hotel.example",
    })!;
    expect(cfg.allowPreferredUsername).toBe(false);
    expect(cfg.allowUnverifiedEmail).toBe(false);
  });
});
