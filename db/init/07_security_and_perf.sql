-- Idempotent security and performance migration (SEC-06, PERF-04, PERF-05).
-- Safe to run on fresh databases (docker-entrypoint-initdb.d) and existing databases:
--   docker compose exec -T db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" < db/init/07_security_and_perf.sql
--
-- On busy production databases, you may create the indexes CONCURRENTLY first using the exact
-- same index names so this script's CREATE INDEX IF NOT EXISTS statements are instant no-ops.

SET search_path = pms;
SET client_min_messages = warning;

-- 1. Missing performance indexes (PERF-04, PERF-05)
CREATE INDEX IF NOT EXISTS idx_fns_sync_runs_hotel_id
    ON fns_sync_runs (hotel_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_fns_sync_runs_hotel_ok_started
    ON fns_sync_runs (hotel_id, started_at DESC)
    WHERE status IN ('ok', 'partial');
CREATE INDEX IF NOT EXISTS idx_reservations_hotel_departure
    ON reservations (hotel_id, departure);
CREATE INDEX IF NOT EXISTS idx_fns_reservations_hotel_departure
    ON fns_reservations (hotel_id, departure);
CREATE INDEX IF NOT EXISTS idx_payments_folio_id
    ON payments (folio_id);
CREATE INDEX IF NOT EXISTS idx_rooms_hotel_in_service
    ON rooms (hotel_id)
    WHERE status = 'in_service';
CREATE INDEX IF NOT EXISTS idx_fns_pos_tickets_hotel_ticket
    ON fns_pos_tickets (hotel_id, ticket_id);
CREATE INDEX IF NOT EXISTS idx_fns_pos_sales_hotel_ticket
    ON fns_pos_sales (hotel_id, ticket_id)
    WHERE ticket_id <> '';
CREATE INDEX IF NOT EXISTS idx_fns_accounting_gastro_ticket
    ON fns_accounting_entries (hotel_id, book, origin, (substr(operational_ref, 2)))
    WHERE origin = 'gastro' AND operational_ref LIKE 'G%';

-- 2. Rewrite v_fns_gastro_tickets so single-ticket and single-hotel filters push down into
--    indexes instead of materializing full-table aggregations across all five CTEs (PERF-04).
DROP VIEW IF EXISTS v_fns_gastro_tickets;
CREATE VIEW v_fns_gastro_tickets WITH (security_invoker = true) AS
WITH ids AS (
    SELECT hotel_id, ticket_id FROM fns_pos_tickets
    UNION
    SELECT hotel_id, ticket_id FROM fns_pos_sales WHERE ticket_id <> ''
    UNION
    SELECT hotel_id, substr(operational_ref, 2) AS ticket_id
    FROM fns_accounting_entries
    WHERE book IN ('production', 'invoices', 'payments') AND origin = 'gastro' AND operational_ref LIKE 'G%'
), t AS NOT MATERIALIZED (
    SELECT hotel_id, ticket_id, min(sale_date) AS sale_date, min(pos_id) AS pos_id,
           string_agg(DISTINCT user_id, ', ') AS user_ids, sum(amount) AS net_amount
    FROM fns_pos_tickets GROUP BY hotel_id, ticket_id
), prod AS NOT MATERIALIZED (
    SELECT e.hotel_id, substr(e.operational_ref, 2) AS ticket_id, min(e.entry_at)::date AS sale_date,
           min(e.pos_id) AS pos_id, max(e.tax_id) AS tax_id,
           -sum(l.amount) FILTER (WHERE l.side = 'debit') AS total,
           sum(l.amount) FILTER (WHERE l.side = 'credit' AND l.tax_rate IS NOT NULL) AS tax,
           sum(l.amount) FILTER (WHERE l.side = 'credit' AND l.tax_rate IS NULL AND l.cc_name ILIKE 'propina%') AS tip,
           string_agg(l.description || ': ' || round(l.amount)::text, '; ' ORDER BY l.line_key)
               FILTER (WHERE l.side = 'credit') AS lines
    FROM fns_accounting_entries e
    JOIN fns_accounting_lines l USING (hotel_id, book, entry_id)
    WHERE e.book = 'production' AND e.origin = 'gastro' AND e.operational_ref LIKE 'G%'
    GROUP BY e.hotel_id, substr(e.operational_ref, 2)
), inv AS NOT MATERIALIZED (
    SELECT hotel_id, substr(operational_ref, 2) AS ticket_id,
           string_agg(DISTINCT coalesce(invoice_code, document), ', ') AS invoices, max(tax_id) AS tax_id
    FROM fns_accounting_entries
    WHERE book = 'invoices' AND origin = 'gastro' AND operational_ref LIKE 'G%'
    GROUP BY hotel_id, substr(operational_ref, 2)
), pay AS NOT MATERIALIZED (
    SELECT e.hotel_id, substr(e.operational_ref, 2) AS ticket_id,
           string_agg(DISTINCT e.payment_method, ', ') AS payment_methods,
           string_agg(DISTINCT e.invoice_code, ', ') AS payment_invoices,
           sum(l.amount) FILTER (WHERE l.side = 'credit') AS paid
    FROM fns_accounting_entries e
    JOIN fns_accounting_lines l USING (hotel_id, book, entry_id)
    WHERE e.book = 'payments' AND e.origin = 'gastro' AND e.operational_ref LIKE 'G%'
    GROUP BY e.hotel_id, substr(e.operational_ref, 2)
), items AS NOT MATERIALIZED (
    SELECT hotel_id, ticket_id, min(sale_date) AS sale_date, min(pos_id) AS pos_id,
           string_agg(trim(to_char(quantity, 'FM999999990.##')) || ' x ' || trim(name) || ': ' || round(value)::text, '; '
                      ORDER BY name) AS products,
           sum(value) AS products_value
    FROM fns_pos_sales WHERE ticket_id <> '' GROUP BY hotel_id, ticket_id
)
SELECT ids.hotel_id, ids.ticket_id,
       coalesce(t.sale_date, items.sale_date, prod.sale_date) AS sale_date,
       coalesce(t.pos_id, items.pos_id, prod.pos_id) AS pos_id,
       pv.name AS outlet,
       t.user_ids,
       coalesce(t.net_amount, prod.total - coalesce(prod.tax, 0)) AS net_amount,  -- net of tax, tip included
       prod.tax, prod.tip, prod.total, items.products, items.products_value, prod.lines,
       coalesce(inv.invoices, pay.payment_invoices) AS invoices,
       pay.payment_methods, pay.paid,
       coalesce(inv.tax_id, prod.tax_id) AS customer_tax_id,
       coalesce(tp.full_name, tp.name) AS customer
FROM ids
LEFT JOIN t USING (hotel_id, ticket_id)
LEFT JOIN prod USING (hotel_id, ticket_id)
LEFT JOIN inv USING (hotel_id, ticket_id)
LEFT JOIN pay USING (hotel_id, ticket_id)
LEFT JOIN items USING (hotel_id, ticket_id)
LEFT JOIN fns_master_items pv ON pv.hotel_id = ids.hotel_id AND pv.kind = 'pv'
     AND pv.item_id = coalesce(t.pos_id, items.pos_id, prod.pos_id)
LEFT JOIN fns_third_parties tp ON tp.hotel_id = ids.hotel_id AND tp.tax_id = coalesce(inv.tax_id, prod.tax_id);
COMMENT ON VIEW v_fns_gastro_tickets IS 'One row per FNS Gastro (restaurant, bar) ticket: ticket number, date, outlet, user ids, net amount (net of tax, tip included), tax, tip, total (paid by the customer), the products (quantity x name: value with tax; products_value their sum, without the tip), its accounting lines by category (e.g. Alimentación, Propina, INC tax), invoice number(s), payment method(s) and amount paid, and the customer. Find a ticket with ticket_id = ''75808''; its product lines are in fns_pos_sales (ticket_id). FNS has no table or time per ticket.';
GRANT SELECT ON v_fns_gastro_tickets TO pms_readonly;

-- 3. Column-level PII restriction on pms_readonly (SEC-06).
--    Revoke direct contact/PII columns (email, phone, birth_date, address, personal notes)
--    from the LLM read-only role while preserving all columns needed by reporting views.
REVOKE SELECT ON guests FROM pms_readonly;
GRANT SELECT (id, first_name, last_name, country, loyalty_tier, created_at)
    ON guests TO pms_readonly;

REVOKE SELECT ON fns_sales_reservations FROM pms_readonly;
GRANT SELECT (
    hotel_id, reservation_id, guest_name, holder_name, company, agency, agent, rate_name,
    nights, booked_at, arrival, departure, room_type, occupancy, segment, subsegment,
    channel, guest_age, guest_gender, nationality, origin, reason, fetched_at,
    room_type_id, holder_id
) ON fns_sales_reservations TO pms_readonly;

REVOKE SELECT ON fns_reservations FROM pms_readonly;
GRANT SELECT (
    hotel_id, localizador, status, channel_id, channel, channel_reservation_id, booking_code,
    booking_type, arrival, departure, nights, guests, arrival_time, payment_model,
    total_price, paid_online, pay_on_arrival, amount_pending, commission, moneda_id,
    booked_at, cancelled_at, modified_at, checked_in_at, checked_out_at, paid_at,
    client_name, client_surname, client_country, holder_name, holder_surname, holder_country,
    special_conditions, fetched_at, company_id, company, company_code, company_tax_id,
    company_type, company_email, company_city, group_booking, walk_in, requested_by,
    created_by, no_show_count, amount_rooms, holder_id, holder_full_name,
    holder_nationality_id, holder_sex, holder_city, holder_province, trip_reason_id
) ON fns_reservations TO pms_readonly;

REVOKE SELECT ON fns_reservation_guests FROM pms_readonly;
GRANT SELECT (
    hotel_id, localizador, detail_id, guest_id, client_id, name, surname, second_surname,
    sex, age, nationality_id, country, city, province
) ON fns_reservation_guests TO pms_readonly;

REVOKE SELECT ON fns_third_parties FROM pms_readonly;
GRANT SELECT (
    hotel_id, tax_id, name, full_name, document_type, city, country_iso, province,
    country, country_id
) ON fns_third_parties TO pms_readonly;
