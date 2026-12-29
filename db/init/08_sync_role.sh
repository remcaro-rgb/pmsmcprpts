#!/bin/bash
# Creates the non-superuser pms_sync role used by the fns-sync daemon (SEC-12).
# Runs once on first container start; safe to re-run on an existing database:
#   docker compose exec -T -e PMS_SYNC_PASSWORD=... db bash < db/init/08_sync_role.sh
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
     -v sync_password="${PMS_SYNC_PASSWORD:?PMS_SYNC_PASSWORD is required}" <<'SQL'
SET client_min_messages = warning;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pms_sync') THEN
        CREATE ROLE pms_sync LOGIN BYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
    END IF;
END $$;

ALTER ROLE pms_sync PASSWORD :'sync_password';
ALTER ROLE pms_sync SET search_path = pms;

GRANT CONNECT ON DATABASE :"DBNAME" TO pms_sync;
GRANT USAGE ON SCHEMA pms TO pms_sync;

-- fns-sync ensures hotel rows and updates currency/total_rooms, without DELETE rights on hotels.
GRANT SELECT, INSERT, UPDATE ON pms.hotels TO pms_sync;
GRANT USAGE, SELECT ON SEQUENCE pms.hotels_id_seq TO pms_sync;

-- Scoped CRUD on FNS import and bookkeeping tables only.
GRANT SELECT, INSERT, UPDATE, DELETE ON
    pms.fns_master_items,
    pms.fns_exchange_rates,
    pms.fns_revenue_daily,
    pms.fns_production_cc,
    pms.fns_production,
    pms.fns_sales_reservations,
    pms.fns_sales_reservation_days,
    pms.fns_pos_sales,
    pms.fns_accounting_entries,
    pms.fns_accounting_lines,
    pms.fns_third_parties,
    pms.fns_reservations,
    pms.fns_reservation_rooms,
    pms.fns_reservation_guests,
    pms.fns_room_blocks,
    pms.fns_availability,
    pms.fns_rates,
    pms.fns_pos_tickets,
    pms.fns_sync_runs,
    pms.fns_sync_steps,
    pms.fns_schema_changes,
    pms.fns_hotels,
    pms.fns_sync_log,
    pms.fns_sync_days,
    pms.fns_import_requests
TO pms_sync;

GRANT USAGE, SELECT ON SEQUENCE
    pms.fns_sync_runs_id_seq,
    pms.fns_hotels_id_seq,
    pms.fns_sync_log_id_seq,
    pms.fns_import_requests_id_seq
TO pms_sync;

-- Explicitly ensure pms_sync has no access to schema app (users, password hashes).
REVOKE ALL ON SCHEMA app FROM pms_sync;
SQL
