import { defineConfig, devices } from "@playwright/test";

// Browser tests run the production build against the real agent service, MCP server and
// database, with a scripted stand-in for Claude (e2e/fake_agent.py). Needs a seeded database:
//   PMS_DATABASE_URL=postgresql://pms_readonly:pms_readonly@localhost:5432/pms npm run build && npm run e2e
const AGENT_PORT = 8101;
const WEB_PORT = 3100;
// A second instance with sign-in on, against a test identity provider (e2e/fake_oidc.py).
const OIDC_PORT = 8102;
const AUTH_WEB_PORT = 3101;
// A third with user accounts (WEB_AUTH=password), when the user directory is available:
//   PMS_TEST_APP_DATABASE_URL=postgresql://pms_app:...@localhost:5432/pms
// Its MCP server runs with PMS_USER_DIRECTORY=true, so each user sees only their hotels.
const APP_DSN = process.env.PMS_TEST_APP_DATABASE_URL;
const ACCOUNTS_MCP_PORT = 8103;
const ACCOUNTS_AGENT_PORT = 8104;
const ACCOUNTS_WEB_PORT = 3102;
// Emails the accounts instance sends end up as files here: <n>.eml by SMTP (e2e/fake_smtp.py), <n>.json
// through the stand-in for Resend (e2e/fake_agent.py).
const SMTP_PORT = 8105;
export const MAIL_FOLDER = "/tmp/pms-mail-e2e";
const ARTIFACTS = "/tmp/pms-artifacts-accounts-e2e"; // files its MCP server makes and its agent sends
const SERVICE_TOKEN = "e2e-service-token-0123456789abcdef0123";
export const ACCOUNTS_ADMIN = { email: "admin@accounts.test", password: "admin-password-e2e" };
// Chat messages the test site takes per client in 10 minutes: room for every chat test's messages
// (chat.spec.ts sends about 30), with the last test going over it on purpose.
export const CHAT_LIMIT = 40;

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  projects: [
    { name: "chat", testMatch: "chat.spec.ts", use: { baseURL: `http://127.0.0.1:${WEB_PORT}` } },
    { name: "sign-in", testMatch: "auth.spec.ts", use: { baseURL: `http://localhost:${AUTH_WEB_PORT}` } },
    ...(APP_DSN
      ? [{ name: "accounts", testMatch: "accounts.spec.ts", use: { baseURL: `http://localhost:${ACCOUNTS_WEB_PORT}` } }]
      : []),
  ],
  use: {
    ...devices["Desktop Chrome"],
    // Use a preinstalled Chromium when the pinned Playwright browser is not downloaded.
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
  },
  webServer: [
    {
      command: `python3 e2e/fake_agent.py --port ${AGENT_PORT}`,
      url: `http://127.0.0.1:${AGENT_PORT}/api/health`,
      env: { PMS_MCP_URL: "", PMS_APP_DATABASE_URL: "" },
      reuseExistingServer: !process.env.CI,
    },
    {
      // The same standalone server the Docker image runs (needs `npm run build`).
      command: "node .next/standalone/server.js",
      url: `http://127.0.0.1:${WEB_PORT}`,
      env: {
        AGENT_URL: `http://127.0.0.1:${AGENT_PORT}`, PORT: String(WEB_PORT), HOSTNAME: "127.0.0.1",
        CHAT_RATE_LIMIT: `${CHAT_LIMIT}/600`,
      },
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `python3 e2e/fake_oidc.py --port ${OIDC_PORT} --client-id web --client-secret web-test-secret`,
      url: `http://127.0.0.1:${OIDC_PORT}/.well-known/openid-configuration`,
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "node .next/standalone/server.js",
      url: `http://127.0.0.1:${AUTH_WEB_PORT}/signed-out`,
      env: {
        AGENT_URL: `http://127.0.0.1:${AGENT_PORT}`, PORT: String(AUTH_WEB_PORT), HOSTNAME: "127.0.0.1",
        WEB_AUTH: "oidc",
        WEB_PUBLIC_URL: `http://localhost:${AUTH_WEB_PORT}`,
        WEB_SESSION_SECRET: "test-session-secret-0123456789abcdef",
        PMS_OIDC_ISSUER: `http://127.0.0.1:${OIDC_PORT}`,
        PMS_OIDC_ALLOW_HTTP: "true",
        WEB_OIDC_CLIENT_ID: "web",
        WEB_OIDC_CLIENT_SECRET: "web-test-secret",
        PMS_ALLOWED_EMAILS: "ann@hotel.example,bob@hotel.example",
      },
      reuseExistingServer: !process.env.CI,
    },
    ...(APP_DSN ? accountsServers(APP_DSN) : []),
  ],
});

function accountsServers(appDsn: string): { command: string; url?: string; port?: number; env?: Record<string, string>; reuseExistingServer: boolean }[] {
  const mcp = `http://127.0.0.1:${ACCOUNTS_MCP_PORT}`;
  const agent = `http://127.0.0.1:${ACCOUNTS_AGENT_PORT}`;
  return [
    {
      command: `python3 e2e/fake_smtp.py --port ${SMTP_PORT} --folder ${MAIL_FOLDER}`,
      port: SMTP_PORT,
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `python3 -m pms_mcp --transport streamable-http --port ${ACCOUNTS_MCP_PORT}`,
      url: `${mcp}/mcp`,
      env: { PYTHONPATH: "../mcp_server", PMS_USER_DIRECTORY: "true", PMS_MCP_SERVICE_TOKEN: SERVICE_TOKEN, PMS_RATE_LIMIT: "off", PMS_ARTIFACTS_DIR: ARTIFACTS },
      reuseExistingServer: !process.env.CI,
    },
    {
      // Creates (or resets) the administrator, then runs the agent with accounts on.
      command:
        `echo "${ACCOUNTS_ADMIN.password}" | python3 -m pms_agent.admin create-admin --email ${ACCOUNTS_ADMIN.email} ` +
        `--name "E2E Admin" --password-stdin && python3 e2e/fake_agent.py --port ${ACCOUNTS_AGENT_PORT}`,
      url: `${agent}/api/health`,
      env: {
        PYTHONPATH: "../agent", PMS_MCP_URL: `${mcp}/mcp`, PMS_MCP_TOKEN: SERVICE_TOKEN, PMS_APP_DATABASE_URL: appDsn, PMS_ARTIFACTS_DIR: ARTIFACTS,
        // The Admin page's AI model tab shows this key until another is saved.
        ANTHROPIC_API_KEY: "sk-ant-e2e-server-key-0123456789-env1",
        // The Admin page's FNS import; nothing answers at FNS_BASE_URL, so "Check connection" fails.
        FNS_USER: "e2e-fns", FNS_PASSWORD: "e2e-fns-secret", FNS_SECRET_KEY: "e2e-secret-key-at-least-32-chars!", FNS_BASE_URL: "http://127.0.0.1:9",
        PMS_SITE_URL: `http://localhost:${ACCOUNTS_WEB_PORT}`, // in the emails
        SMTP_HOST: "127.0.0.1", SMTP_PORT: String(SMTP_PORT), SMTP_SECURITY: "none", SMTP_FROM: "reports@accounts.test",
        E2E_MAIL_FOLDER: MAIL_FOLDER,
      },
      reuseExistingServer: !process.env.CI,
    },
    {
      command: "node .next/standalone/server.js",
      url: `http://127.0.0.1:${ACCOUNTS_WEB_PORT}/login`,
      env: {
        AGENT_URL: agent, PORT: String(ACCOUNTS_WEB_PORT), HOSTNAME: "127.0.0.1",
        WEB_AUTH: "password",
        WEB_SESSION_SECRET: "test-session-secret-0123456789abcdef",
        TRUST_PROXY: "true", // so tests can come from different addresses: each has a limit of sign-ins
      },
      reuseExistingServer: !process.env.CI,
    },
  ];
}
