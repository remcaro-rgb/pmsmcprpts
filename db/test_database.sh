#!/usr/bin/env bash
# The schema, roles and sample data in an empty database `pms` owned by the superuser `pms`, for the
# tests (.github/workflows). PGHOST, PGUSER, PGPASSWORD and DATABASE_URL say where it is.
set -euo pipefail
cd "$(dirname "$0")/.."
export POSTGRES_USER=pms POSTGRES_DB=pms
run() { psql -d pms -v ON_ERROR_STOP=1 -q "$@"; }
run -f db/init/01_schema.sql -f db/init/02_views.sql
PMS_READONLY_PASSWORD=pms_readonly bash db/init/03_readonly_role.sh
run -f db/init/04_hotel_access.sql
PMS_APP_PASSWORD=pms_app bash db/init/05_users.sh
run -f db/init/06_fns.sql -f db/init/07_security_and_perf.sql
PMS_SYNC_PASSWORD=pms_sync bash db/init/08_sync_role.sh
python db/seed.py
