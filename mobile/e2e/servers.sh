#!/usr/bin/env bash
# The app's servers with test data, for a simulator on this machine: the MCP server, the agent with a
# scripted stand-in for Claude, a mailbox and the built website with accounts, on port 3102.
# Needs the seeded database of .github/workflows/ci.yml, `pip install` of both services and
# `npm run build` in web/. Sign in as admin@accounts.test / admin-password-e2e, or as the user of
# new_user.py. Ctrl-C stops them all.
set -euo pipefail
cd "$(dirname "$0")/../../web"
: "${PMS_DATABASE_URL:=postgresql://pms_readonly:pms_readonly@localhost:5432/pms}"
: "${PMS_TEST_APP_DATABASE_URL:=postgresql://pms_app:pms_app@localhost:5432/pms}"
export PMS_DATABASE_URL PYTHONPATH=../mcp_server:../agent PMS_ARTIFACTS_DIR=/tmp/pms-artifacts-mobile
TOKEN=mobile-service-token-0123456789abcdef
trap 'kill $(jobs -p) 2>/dev/null' EXIT

wait_for() { for _ in $(seq 60); do curl -s -o /dev/null "$1" && return; sleep 1; done; echo "No answer from $1" >&2; exit 1; }

python3 e2e/fake_smtp.py --port 8115 --folder /tmp/pms-mail-mobile &
# A simulator on the same machine leaves the database little time.
PMS_STATEMENT_TIMEOUT_MS=60000 PMS_USER_DIRECTORY=true PMS_MCP_SERVICE_TOKEN=$TOKEN PMS_RATE_LIMIT=off \
  python3 -m pms_mcp --transport streamable-http --port 8113 &
wait_for http://127.0.0.1:8113/mcp

export PMS_MCP_URL=http://127.0.0.1:8113/mcp PMS_MCP_TOKEN=$TOKEN PMS_APP_DATABASE_URL=$PMS_TEST_APP_DATABASE_URL
export FNS_SECRET_KEY="test-secret-key-at-least-32-characters"
echo "admin-password-e2e" | python3 -m pms_agent.admin create-admin --email admin@accounts.test --name "Ana Admin" --password-stdin
python3 ../mobile/e2e/new_user.py
ANTHROPIC_API_KEY=sk-ant-test-key-0123456789 \
  SMTP_HOST=127.0.0.1 SMTP_PORT=8115 SMTP_SECURITY=none SMTP_FROM=reports@accounts.test \
  python3 e2e/fake_agent.py --port 8114 &
wait_for http://127.0.0.1:8114/api/health

AGENT_URL=http://127.0.0.1:8114 PORT=3102 HOSTNAME=127.0.0.1 CHAT_RATE_LIMIT=200/600 \
  WEB_AUTH=password WEB_SESSION_SECRET=test-session-secret-0123456789abcdef node .next/standalone/server.js &
wait_for http://127.0.0.1:3102/login
echo "Ready: http://localhost:3102"
wait
