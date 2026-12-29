-- Data imported every day from the FNSrooms PMS API (fns_sync/), one hotel per FNS
-- alojamiento_id. Tables live in schema pms next to the sample tables, so the MCP server's tools
-- see them, and each has hotel_id with the same row-level security as the rest: a user sees only
-- the hotels assigned to them. Amounts are in the hotel's currency (hotels.currency), net of tax
-- unless the column says otherwise.
--
-- Runs on first database start and again every time the fns-sync service starts (safe to re-run).

SET search_path = pms;
SET client_min_messages = warning;

-- Master data of the hotel (maestros/alojamiento.php): room types (th), cost centres (cc), offers,
-- channels, segments, agencies... one row per item.
CREATE TABLE IF NOT EXISTS fns_master_items (
    hotel_id   integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    kind       text NOT NULL,
    item_id    text NOT NULL,
    name       text,
    data       jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, kind, item_id)
);
COMMENT ON TABLE fns_master_items IS 'FNS master data per hotel. kind: th (room types), cc (cost centres), ofertas (offers/rates), canales (channels), subcanales, segmentos (market segments), agencias (travel agencies), agentes, empresas (companies), paises (countries), usuarios, sucursales, salones (event rooms), pv (points of sale), servicios, habitaciones (rooms), th_completo, clientes, alojamientos. item_id is the FNS id used in other fns_* tables (e.g. fns_production_cc.cc_id = item_id where kind = ''cc'').';

-- Daily exchange rates (maestros/cambio.php): 1 unit of from_moneda_id = rate units of to_moneda_id.
CREATE TABLE IF NOT EXISTS fns_exchange_rates (
    rate_date      date NOT NULL,
    from_moneda_id integer NOT NULL,
    to_moneda_id   integer NOT NULL,
    rate           numeric NOT NULL,
    PRIMARY KEY (rate_date, from_moneda_id, to_moneda_id)
);
COMMENT ON TABLE fns_exchange_rates IS 'Daily FNS exchange rates: amount_in_to = amount_in_from * rate. FNS currency ids: 1 = EUR, 2 = USD; hotels.currency is the hotel''s own currency.';

-- Revenue report per stay date (ventas/revenue.php): past days are actuals, future days are
-- on-the-books business.
CREATE TABLE IF NOT EXISTS fns_revenue_daily (
    hotel_id          integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    stay_date         date NOT NULL,
    rooms_total       integer,  -- num_hab_tot: rooms available that day (blocked rooms excluded)
    rooms_blocked     integer,  -- bloqueadas: rooms out of order / blocked
    rooms_sold        integer,  -- ocupadas: occupied rooms that generate revenue
    rooms_occupied    integer,  -- ocupadas_totales: occupied rooms including complimentary
    rooms_complimentary integer,  -- ocupadas_sinprecio: complimentary (free) rooms
    rooms_unsold      integer,  -- disponibles: rooms still available to sell
    day_use           integer,
    group_rooms       integer,  -- habitaciones_grupo
    room_revenue      numeric,  -- precio_total_act: room revenue
    commission        numeric,  -- comision: commissions paid on the room revenue
    adr               numeric,  -- precio_medio: room_revenue / rooms_sold
    occupancy_pct     numeric,  -- porc_cos_ocu: rooms_sold / rooms_total * 100
    occupancy_all_pct numeric,  -- porc_gen_ocu: rooms_occupied / rooms_total * 100
    revpar            numeric,  -- room_revenue / rooms_total
    arrivals          integer,  -- checkin
    departures        integer,  -- checkout
    avg_length_of_stay numeric, -- estancia_media
    extra_beds        integer,
    cribs             integer,
    guests            integer,  -- pax: guests in paying rooms
    guests_total      integer,  -- pax_totales: guests including complimentary rooms
    adults            integer,
    teens             integer,
    children          integer,
    babies            integer,
    no_shows          integer,  -- reservas_noshow
    cancellations     integer,  -- canceladas: reservations cancelled
    fetched_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, stay_date)
);
COMMENT ON TABLE fns_revenue_daily IS 'FNS revenue report: one row per hotel and stay date with rooms, occupancy, ADR, RevPAR, arrivals, guests and cancellations (room revenue only, net of tax). Future dates are on-the-books. For a period: occupancy = sum(rooms_sold)/sum(rooms_total), ADR = sum(room_revenue)/sum(rooms_sold), RevPAR = sum(room_revenue)/sum(rooms_total); never average the daily *_pct, adr or revpar columns. Also in v_daily_kpis.';

-- Production (sales) per day and cost centre (ventas/produccion_cc.php).
CREATE TABLE IF NOT EXISTS fns_production_cc (
    hotel_id   integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    prod_date  date NOT NULL,
    cc_id      text NOT NULL,
    amount     numeric NOT NULL,
    PRIMARY KEY (hotel_id, prod_date, cc_id)
);
COMMENT ON TABLE fns_production_cc IS 'FNS production (revenue by service date) per day and cost centre, net of tax: rooms, food & beverage, events, spa... Cost centre names: fns_master_items kind = ''cc'' (item_id = cc_id). Total hotel revenue for a day = sum(amount).';

-- Production per day by channel and market segment (ventas/produccion.php grouped by canal_id,
-- segmento_id).
CREATE TABLE IF NOT EXISTS fns_production (
    hotel_id   integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    prod_date  date NOT NULL,  -- first day of the period
    period_end date,           -- last day of the period (= prod_date for a single day)
    channel_id text NOT NULL,  -- '' when not applicable
    segment_id text NOT NULL,  -- '' when not applicable
    amount     numeric NOT NULL,
    PRIMARY KEY (hotel_id, prod_date, channel_id, segment_id)
);
-- Databases created before periods: add the column; their rows are single days.
ALTER TABLE fns_production ADD COLUMN IF NOT EXISTS period_end date;
UPDATE fns_production SET period_end = prod_date WHERE period_end IS NULL;
COMMENT ON TABLE fns_production IS 'FNS production (revenue by service date, all sources: rooms, events, F&B), net of tax, per sales channel and period prod_date..period_end. The first import stores its history as one long period per channel (the API report has no dates); recent days are single days (period_end = prod_date). Periods never overlap: for a date range, sum the rows whose period lies inside it, and say when a long period only partly overlaps the range. For revenue by channel or segment per day or month, use v_fns_reservation_revenue instead. Channel names: fns_master_items kind = ''canales'' (channel_id; 0 = no channel); segment_id is empty (the API gives no segment split).';

-- Production per reservation and guest with a breakdown per stay day (custom/ventas1.php).
CREATE TABLE IF NOT EXISTS fns_sales_reservations (
    hotel_id        integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    reservation_id  bigint NOT NULL,
    guest_name      text NOT NULL,
    holder_name     text,
    holder_email    text,
    company         text,
    agency          text,
    agent           text,
    rate_name       text,
    nights          integer,
    booked_at       timestamp,
    arrival         date,
    departure       date,
    room_type       text,
    occupancy       integer,  -- people in the reservation
    segment         text,
    subsegment      text,
    channel         text,
    guest_age       integer,
    guest_gender    text,
    nationality     text,
    origin          text,     -- procedencia: where the guest travels from
    reason          text,     -- motivo: reason for the trip
    fetched_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, reservation_id, guest_name)
);
COMMENT ON TABLE fns_sales_reservations IS 'FNS reservations with their guests: one row per reservation and guest (a reservation with 2 guests has 2 rows) with channel, segment, rate, room type, dates and guest age, gender, nationality and origin. Revenue per day: fns_sales_reservation_days, or v_fns_reservation_revenue (one row per reservation and day, no duplicates).';

CREATE TABLE IF NOT EXISTS fns_sales_reservation_days (
    hotel_id        integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    reservation_id  bigint NOT NULL,
    guest_name      text NOT NULL,
    prod_date       date NOT NULL,
    room_revenue    numeric,  -- rrev
    other_revenue   numeric,  -- orev: other services charged to the reservation
    cost            numeric,
    courtesy        numeric,  -- cortesia: complimentary amount
    PRIMARY KEY (hotel_id, reservation_id, guest_name, prod_date),
    FOREIGN KEY (hotel_id, reservation_id, guest_name)
        REFERENCES fns_sales_reservations ON DELETE CASCADE
);
COMMENT ON TABLE fns_sales_reservation_days IS 'Revenue per reservation, guest and day. The amounts repeat on each guest of the same reservation: sum them per reservation from v_fns_reservation_revenue instead, or you will double count.';

CREATE OR REPLACE VIEW v_fns_reservation_revenue WITH (security_invoker = true) AS
SELECT DISTINCT ON (d.hotel_id, d.reservation_id, d.prod_date)
       d.hotel_id, h.code AS hotel_code, d.reservation_id, d.prod_date,
       d.room_revenue, d.other_revenue, d.cost, d.courtesy,
       r.channel, r.segment, r.subsegment, r.rate_name, r.room_type, r.company, r.agency,
       r.arrival, r.departure, r.nights, r.booked_at
FROM fns_sales_reservation_days d
JOIN fns_sales_reservations r USING (hotel_id, reservation_id, guest_name)
JOIN hotels h ON h.id = d.hotel_id
ORDER BY d.hotel_id, d.reservation_id, d.prod_date, d.guest_name;
COMMENT ON VIEW v_fns_reservation_revenue IS 'One row per FNS reservation and stay day with room and other revenue and the reservation''s channel, segment, rate, room type, company and agency. Use for revenue by channel, segment, rate or room type.';

-- Point-of-sale (restaurant, bar) sales per day and item (ventas/pos.php).
CREATE TABLE IF NOT EXISTS fns_pos_sales (
    hotel_id    integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    pos_id      text NOT NULL,   -- punto_de_venta_id; names in fns_master_items kind = 'pv'
    sale_date   date NOT NULL,
    recipe_id   text NOT NULL,
    code        text,
    name        text,
    quantity    numeric,
    value       numeric,         -- valor: sales value
    tax         numeric,
    cost        numeric,
    PRIMARY KEY (hotel_id, pos_id, sale_date, recipe_id)
);
COMMENT ON TABLE fns_pos_sales IS 'FNS point-of-sale (Gastro: restaurants, bars) sales per day, outlet and item: quantity sold, sales value, tax and cost. Outlet names: fns_master_items kind = ''pv''.';

-- Accounting (contabilidad/cobros.php, facturacion.php, produccion.php): entries with their debit
-- and credit lines, and the third parties (guests, companies) they belong to.
CREATE TABLE IF NOT EXISTS fns_accounting_entries (
    hotel_id         integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    book             text NOT NULL CHECK (book IN ('payments', 'invoices', 'production')),
    entry_id         text NOT NULL,   -- identificador
    entry_at         timestamp,
    operational_ref  text,            -- auxiliar_operativo, e.g. R12345 = reservation 12345
    origin           text,            -- origen: reservas, eventos, gastro
    moneda_id        integer,
    currency         text,
    tax_id           text,            -- cif: NIF/CIF of the third party
    document         text,
    invoice_id       text,
    invoice_code     text,
    invoice_type     text,
    payment_method_id text,
    payment_method   text,            -- fp_codigo, e.g. TARJETA (card), EFECTIVO (cash)
    account_type     text,            -- tipocuenta
    PRIMARY KEY (hotel_id, book, entry_id)
);
COMMENT ON TABLE fns_accounting_entries IS 'FNS accounting entries. book: payments (cobros: payments and deposits received), invoices (facturacion: invoices issued), production (produccion: revenue produced, invoiced or not). Lines in fns_accounting_lines; third party in fns_third_parties (tax_id).';

CREATE TABLE IF NOT EXISTS fns_accounting_lines (
    hotel_id      integer NOT NULL,
    book          text NOT NULL,
    entry_id      text NOT NULL,
    side          text NOT NULL CHECK (side IN ('debit', 'credit')),
    line_key      text NOT NULL,
    account       text,
    description   text,
    amount        numeric,   -- debit lines are negative, credit lines positive
    tax_base      numeric,
    tax_rate      numeric,   -- percent
    cc_id         text,
    cc_name       text,
    payment_method_id text,
    PRIMARY KEY (hotel_id, book, entry_id, side, line_key),
    FOREIGN KEY (hotel_id, book, entry_id) REFERENCES fns_accounting_entries ON DELETE CASCADE
);
COMMENT ON TABLE fns_accounting_lines IS 'Debit and credit lines of FNS accounting entries: ledger account, description, amount (debit negative, credit positive), tax base and rate, cost centre. Example: payments received by method = sum(credit amount) of book payments grouped by fns_accounting_entries.payment_method.';

CREATE TABLE IF NOT EXISTS fns_third_parties (
    hotel_id      integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    tax_id        text NOT NULL,
    name          text,
    full_name     text,
    document_type text,
    address       text,
    city          text,
    email         text,
    country_iso   text,
    PRIMARY KEY (hotel_id, tax_id)
);
COMMENT ON TABLE fns_third_parties IS 'Guests and companies in FNS accounting entries, by tax id (fns_accounting_entries.tax_id).';

-- Reservations (reservas/listado.php), by creation date.
CREATE TABLE IF NOT EXISTS fns_reservations (
    hotel_id        integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    localizador     text NOT NULL,    -- booking reference
    status          text,             -- estado: Confirmada, Cancelada, Modificada...
    channel_id      integer,
    channel         text,             -- channel_nombre: Booking, Expedia, fnsRooms (direct)...
    channel_reservation_id text,
    booking_code    text,             -- cod_res
    booking_type    text,             -- tipo: individual, grupo
    arrival         date,
    departure       date,
    nights          integer GENERATED ALWAYS AS (departure - arrival) STORED,
    guests          integer,
    arrival_time    time,
    payment_model   text,             -- e.g. Al Hotel (pay at hotel), Prepago
    total_price     numeric,
    paid_online     numeric,
    pay_on_arrival  numeric,
    amount_pending  numeric,
    commission      numeric,
    moneda_id       integer,
    booked_at       timestamp,        -- creation_date
    cancelled_at    timestamp,
    modified_at     timestamp,
    checked_in_at   timestamp,
    checked_out_at  timestamp,
    paid_at         timestamp,
    client_name     text,
    client_surname  text,
    client_email    text,
    client_phone    text,
    client_country  text,
    holder_name     text,
    holder_surname  text,
    holder_email    text,
    holder_phone    text,
    holder_country  text,
    special_conditions text,
    fetched_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, localizador)
);
COMMENT ON TABLE fns_reservations IS 'FNS reservations: status, channel, dates, nights, guests, total price, commission, payment, check-in/out times and the client and holder (name, email, phone, country). Rooms per reservation in fns_reservation_rooms. Lead time = arrival - booked_at::date. Cancelled: status ILIKE ''cancel%'' or cancelled_at IS NOT NULL.';

CREATE TABLE IF NOT EXISTS fns_reservation_rooms (
    hotel_id     integer NOT NULL,
    localizador  text NOT NULL,
    detail_id    text NOT NULL,
    reservation_id bigint,          -- FNS internal id (fns_sales_reservations.reservation_id)
    room_type_id text,              -- names in fns_master_items kind = 'th'
    occupancy    integer,
    meal_plan_id text,              -- regimen_id
    offer_id     text,              -- oferta_id; names in fns_master_items kind = 'ofertas'
    price        numeric,
    price_after_tax numeric,
    client_name  text,
    arrival      date,
    departure    date,
    nights       integer,
    room_id      text,              -- habitacion_id: the room assigned (NULL until one is)
    room         text,              -- habitacion_nombre: the room number or name shown to staff, e.g. '201'
    room_code    text,              -- habitacion_codigo
    guests       integer,           -- huespedes.numero: guests registered in this room
    PRIMARY KEY (hotel_id, localizador, detail_id),
    FOREIGN KEY (hotel_id, localizador) REFERENCES fns_reservations ON DELETE CASCADE
);
-- Databases from before the room assignment was kept.
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room_id text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room_code text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS guests integer;
COMMENT ON TABLE fns_reservation_rooms IS 'Rooms of each FNS reservation: the room assigned (room = its number, e.g. ''201''; NULL until assigned), room type, occupancy, guests registered, meal plan, offer (rate), price before and after tax and dates. A room is occupied the nights arrival <= date < departure. Guests in each room: fns_reservation_guests.';

-- The guests registered in each room of a reservation (the huespedes of reservas/listado), for
-- "who stayed on ..." and room lists. Identity document numbers and addresses aren't kept.
CREATE TABLE IF NOT EXISTS fns_reservation_guests (
    hotel_id     integer NOT NULL,
    localizador  text NOT NULL,
    detail_id    text NOT NULL,     -- the room line (fns_reservation_rooms.detail_id)
    guest_id     text NOT NULL,     -- FNS id of this guest in this booking
    client_id    text,              -- cliente_id: the same person across bookings
    name         text,
    surname      text,
    second_surname text,
    sex          text,              -- M / F as FNS records it
    age          integer,
    birth_date   date,
    nationality_id text,            -- FNS country id; names in fns_master_items kind = 'paises'
    country      text,
    city         text,
    email        text,
    phone        text,
    PRIMARY KEY (hotel_id, localizador, detail_id, guest_id),
    FOREIGN KEY (hotel_id, localizador) REFERENCES fns_reservations ON DELETE CASCADE
);
COMMENT ON TABLE fns_reservation_guests IS 'Guests registered in each room of an FNS reservation (name, sex, age, nationality, contact). Join fns_reservation_rooms on (hotel_id, localizador, detail_id) for the room number and the dates they stayed.';

-- Rooms blocked (out of order / maintenance) (reservas/bloqueos.php).
CREATE TABLE IF NOT EXISTS fns_room_blocks (
    hotel_id     integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    block_id     text NOT NULL,
    room_type_id text,
    room_type    text,
    room_id      text,
    room         text,
    start_date   date,
    end_date     date,
    reason       text,
    created_at   timestamp,
    updated_at   timestamp,
    PRIMARY KEY (hotel_id, block_id)
);
COMMENT ON TABLE fns_room_blocks IS 'FNS room blocks (out of order, maintenance): room, room type, start and end date (inclusive) and reason.';

-- Availability, prices and restrictions for upcoming dates (disponibilidad/consulta.php), latest
-- values from the last sync.
CREATE TABLE IF NOT EXISTS fns_availability (
    hotel_id     integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    stay_date    date NOT NULL,
    room_type_id text NOT NULL,
    available    integer,
    fetched_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, stay_date, room_type_id)
);
COMMENT ON TABLE fns_availability IS 'FNS rooms still available to sell per upcoming date and room type, as of the last daily sync (fetched_at). Room type names: fns_master_items kind = ''th''.';

CREATE TABLE IF NOT EXISTS fns_rates (
    hotel_id     integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    stay_date    date NOT NULL,
    room_type_id text NOT NULL,
    rate_id      text NOT NULL,     -- offer id; names in fns_master_items kind = 'ofertas'
    occupancy    integer NOT NULL,  -- people; 0 when the rate has no prices that day
    price        numeric,
    min_stay     integer,           -- minlos
    closed       boolean,           -- closerate
    closed_to_arrival boolean,
    closed_to_departure boolean,
    release_days integer,
    fetched_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, stay_date, room_type_id, rate_id, occupancy)
);
COMMENT ON TABLE fns_rates IS 'FNS selling prices per upcoming date, room type, rate and occupancy, with restrictions (minimum stay, closed, closed to arrival/departure, release), as of the last daily sync.';

-- Sync bookkeeping, for the fns-sync service only.
CREATE TABLE IF NOT EXISTS fns_sync_runs (
    id           bigserial PRIMARY KEY,
    hotel_id     integer REFERENCES hotels ON DELETE CASCADE,
    started_at   timestamptz NOT NULL DEFAULT now(),
    finished_at  timestamptz,
    status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'failed')),
    backfill     boolean NOT NULL DEFAULT false,
    calls        jsonb NOT NULL DEFAULT '[]'
);
COMMENT ON TABLE fns_sync_runs IS 'Daily FNS imports: when they ran, whether each API call succeeded and how many rows it stored.';

-- Which import steps have loaded their full history, so an interrupted first import resumes
-- where it stopped instead of starting over.
CREATE TABLE IF NOT EXISTS fns_sync_steps (
    hotel_id     integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    step         text NOT NULL,
    history_from date NOT NULL,
    loaded_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (hotel_id, step)
);
REVOKE ALL ON fns_sync_steps FROM pms_readonly;

-- Changes that need the history of some steps imported again, each applied once: forgetting that
-- a step loaded its history makes the next import load it again with the new fields.
CREATE TABLE IF NOT EXISTS fns_schema_changes (
    name       text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON fns_schema_changes FROM pms_readonly;
-- Every field the web services send: rooms and guests, company, accounting outlet and invoice.
WITH first_time AS (
    INSERT INTO fns_schema_changes (name) VALUES ('all-fields-2026-12') ON CONFLICT DO NOTHING RETURNING name
)
DELETE FROM fns_sync_steps
WHERE step IN ('reservations', 'accounting', 'sales_reservations', 'revenue') AND EXISTS (SELECT 1 FROM first_time);

-- Live progress of a running import (step, calls made of those planned, rows), for the Admin page.
ALTER TABLE fns_sync_runs ADD COLUMN IF NOT EXISTS progress jsonb;

-- The hotels the fns-sync service imports, added in the website's Admin page (the one in .env is
-- added on the service's first start). hotel_id is set by the first import, which creates the
-- hotels row. fns_password is encrypted with FNS_SECRET_KEY; both credentials empty: the FNS
-- account in .env (FNS_USER, FNS_PASSWORD).
CREATE TABLE IF NOT EXISTS fns_hotels (
    id               serial PRIMARY KEY,
    alojamiento_id   integer NOT NULL UNIQUE CHECK (alojamiento_id > 0),
    central_id       integer CHECK (central_id > 0),  -- optional
    pms_id           integer CHECK (pms_id >= 0),  -- optional; 0 is sent to FNS as pms_id 0
    code             text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_-]{2,12}$'),
    name             text NOT NULL CHECK (btrim(name) <> ''),
    city             text NOT NULL DEFAULT '',
    country          text NOT NULL DEFAULT '',
    timezone         text NOT NULL DEFAULT 'Europe/Madrid',
    moneda_id        integer CHECK (moneda_id > 0),
    currency         text CHECK (currency ~ '^[A-Z]{3}$'),
    sync_time        time NOT NULL DEFAULT '03:00',
    backfill_days    integer NOT NULL DEFAULT 365 CHECK (backfill_days BETWEEN 1 AND 3660),
    fns_user         text,
    fns_password     text,
    enabled          boolean NOT NULL DEFAULT true,
    run_requested_at timestamptz,  -- "Import now" in the Admin page
    hotel_id         integer UNIQUE REFERENCES hotels ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE fns_hotels ALTER COLUMN central_id DROP NOT NULL;  -- databases from before it was optional
ALTER TABLE fns_hotels DROP CONSTRAINT IF EXISTS fns_hotels_pms_id_check;  -- it was > 0
ALTER TABLE fns_hotels ADD CONSTRAINT fns_hotels_pms_id_check CHECK (pms_id >= 0);
ALTER TABLE fns_hotels ADD COLUMN IF NOT EXISTS zona text;  -- optional; FNS's new web services need it
ALTER TABLE fns_hotels ADD COLUMN IF NOT EXISTS base_url text;  -- FNS web service; empty: FNS_BASE_URL in .env
COMMENT ON TABLE fns_hotels IS 'Hotels imported from FNSrooms and their import settings (fns-sync service).';
REVOKE ALL ON fns_hotels FROM pms_readonly;

-- The importer's log, shown in the Admin page (Import log): each line with its hotel and import,
-- and for an API call the request (a curl command without the password) and what the API answered.
-- Lines older than FNS_LOG_DAYS (90) are deleted.
CREATE TABLE IF NOT EXISTS fns_sync_log (
    id       bigserial PRIMARY KEY,
    at       timestamptz NOT NULL DEFAULT now(),
    hotel_id integer REFERENCES hotels ON DELETE CASCADE,
    run_id   bigint REFERENCES fns_sync_runs ON DELETE SET NULL,
    level    text NOT NULL CHECK (level IN ('error', 'warning', 'info')),
    message  text NOT NULL,
    command  text,
    output   text
);
CREATE INDEX IF NOT EXISTS fns_sync_log_at ON fns_sync_log (at DESC);
CREATE INDEX IF NOT EXISTS fns_sync_log_hotel ON fns_sync_log (hotel_id, at DESC);
REVOKE ALL ON fns_sync_log FROM pms_readonly;

-- Which past days each web service has been imported for (Admin page, Imported days): one row per hotel,
-- web service (the importer's name for it, as in fns_sync_runs.calls) and day. ok_at: the last import
-- that saved the day (its data stays when a later one fails); failed_at, error: the last one that
-- didn't. No row: never asked for. Only days that had ended when they were asked for are kept.
CREATE TABLE IF NOT EXISTS fns_sync_days (
    hotel_id  integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    service   text NOT NULL,
    day       date NOT NULL,
    ok_at     timestamptz,
    failed_at timestamptz,
    error     text,
    PRIMARY KEY (hotel_id, day, service)
);
COMMENT ON TABLE fns_sync_days IS 'Which past days each FNS web service has been imported for, per hotel.';
REVOKE ALL ON fns_sync_days FROM pms_readonly;

-- Days an administrator asked to import (Admin page), done by the fns-sync service one at a time.
CREATE TABLE IF NOT EXISTS fns_import_requests (
    id           bigserial PRIMARY KEY,
    fns_hotel_id integer NOT NULL REFERENCES fns_hotels ON DELETE CASCADE,
    days         date[] NOT NULL CHECK (cardinality(days) > 0),
    replace      boolean NOT NULL,  -- false: only what isn't imported yet; true: everything again
    status       text NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'ok', 'partial', 'failed', 'cancelled')),
    requested_by text,
    requested_at timestamptz NOT NULL DEFAULT now(),
    started_at   timestamptz,
    finished_at  timestamptz,
    attempts     integer NOT NULL DEFAULT 0,
    run_id       bigint REFERENCES fns_sync_runs ON DELETE SET NULL,
    error        text
);
CREATE INDEX IF NOT EXISTS fns_import_requests_waiting ON fns_import_requests (id) WHERE status IN ('queued', 'running');
COMMENT ON TABLE fns_import_requests IS 'Days administrators asked the FNS importer to import, and how each request went.';
REVOKE ALL ON fns_import_requests FROM pms_readonly;

-- The agent's role (05_users.sh) manages them from the Admin page and reads the import log.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pms_app') THEN
        GRANT SELECT, INSERT, UPDATE ON fns_hotels TO pms_app;
        GRANT USAGE ON SEQUENCE fns_hotels_id_seq TO pms_app;
        GRANT SELECT ON fns_sync_runs, fns_sync_steps, fns_sync_log, fns_sync_days TO pms_app;
        GRANT SELECT, INSERT, UPDATE ON fns_import_requests TO pms_app;
        GRANT USAGE ON SEQUENCE fns_import_requests_id_seq TO pms_app;
    END IF;
    -- The importer's (08_sync_role.sh), in a database it already works in.
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pms_sync') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON fns_sync_days, fns_import_requests TO pms_sync;
        GRANT USAGE, SELECT ON SEQUENCE fns_import_requests_id_seq TO pms_sync;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS fns_reservations_arrival ON fns_reservations (hotel_id, arrival);
CREATE INDEX IF NOT EXISTS idx_fns_reservations_hotel_departure ON fns_reservations (hotel_id, departure);
CREATE INDEX IF NOT EXISTS fns_reservations_booked ON fns_reservations (hotel_id, booked_at);
CREATE INDEX IF NOT EXISTS fns_sales_reservations_arrival ON fns_sales_reservations (hotel_id, arrival);
CREATE INDEX IF NOT EXISTS fns_accounting_entries_at ON fns_accounting_entries (hotel_id, entry_at);
CREATE INDEX IF NOT EXISTS idx_fns_sync_runs_hotel_id ON fns_sync_runs (hotel_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_fns_sync_runs_hotel_ok_started ON fns_sync_runs (hotel_id, started_at DESC)
    WHERE status IN ('ok', 'partial');

-- Everything else the web services answer with (added after the first version; ADD COLUMN IF NOT
-- EXISTS brings older databases up to date). Identity document numbers and personal addresses
-- aren't kept.
ALTER TABLE fns_revenue_daily ADD COLUMN IF NOT EXISTS rooms_unavailable integer;
ALTER TABLE fns_revenue_daily ADD COLUMN IF NOT EXISTS guests_complimentary integer;
COMMENT ON COLUMN fns_revenue_daily.rooms_unavailable IS 'nodisponibles: rooms not available to sell (blocked, out of order)';
COMMENT ON COLUMN fns_revenue_daily.guests_complimentary IS 'pax_sinprecio: guests in complimentary rooms';

ALTER TABLE fns_sales_reservations ADD COLUMN IF NOT EXISTS room_type_id text;
ALTER TABLE fns_sales_reservations ADD COLUMN IF NOT EXISTS holder_id text;
COMMENT ON COLUMN fns_sales_reservations.room_type_id IS 'id_th; names in fns_master_items kind = ''th''';
COMMENT ON COLUMN fns_sales_reservations.holder_id IS 'id_titular: FNS client id of the holder';

ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS element_id text;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS pos_id text;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS source text;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS invoice_concept text;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS invoice_date date;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS invoice_due date;
ALTER TABLE fns_accounting_entries ADD COLUMN IF NOT EXISTS extra jsonb;
COMMENT ON COLUMN fns_accounting_entries.operational_ref IS 'auxiliar_operativo: what the entry is for. R<reservation_id> = a reservation, E<event> = an event, G<ticket> = a Gastro (restaurant/bar) ticket, e.g. G75808 = ticket 75808';
COMMENT ON COLUMN fns_accounting_entries.element_id IS 'elemento_id: the item invoiced or produced (G<ticket>, C<line>, D<detail>...)';
COMMENT ON COLUMN fns_accounting_entries.pos_id IS 'punto_de_venta_id: Gastro outlet; names in fns_master_items kind = ''pv''';
COMMENT ON COLUMN fns_accounting_entries.source IS 'fuente: cobros, facturas, produccion';
COMMENT ON COLUMN fns_accounting_entries.invoice_concept IS 'Of the invoice a payment settles, e.g. ''Tiquet Restaurante 75808'' or ''RESERVA ID 6029794 HAB 404''';
COMMENT ON COLUMN fns_accounting_entries.invoice_code IS 'factura_codigo (or the code of the invoice a payment settles, e.g. POSR19841)';
COMMENT ON COLUMN fns_accounting_entries.extra IS 'adicionales: extra references of a payment (aux1, aux2, e.g. card authorisation and brand)';

ALTER TABLE fns_accounting_lines ADD COLUMN IF NOT EXISTS subcc_id text;
ALTER TABLE fns_accounting_lines ADD COLUMN IF NOT EXISTS cc_code text;
ALTER TABLE fns_accounting_lines ADD COLUMN IF NOT EXISTS account_type text;
ALTER TABLE fns_accounting_lines ADD COLUMN IF NOT EXISTS related_payment_id text;
COMMENT ON COLUMN fns_accounting_lines.subcc_id IS 'Sub cost centre, e.g. food or drinks within Restaurante (the line description names it)';
COMMENT ON COLUMN fns_accounting_lines.related_payment_id IS 'cobro_rel_id: the payment this line relates to';

ALTER TABLE fns_third_parties ADD COLUMN IF NOT EXISTS province text;
ALTER TABLE fns_third_parties ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE fns_third_parties ADD COLUMN IF NOT EXISTS country_id text;

ALTER TABLE fns_room_blocks ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE fns_room_blocks ADD COLUMN IF NOT EXISTS updated_by text;
COMMENT ON COLUMN fns_room_blocks.created_by IS 'FNS user id; names in fns_master_items kind = ''usuarios''';

ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_id text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_code text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_tax_id text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_type text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_email text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS company_city text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS group_booking boolean;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS walk_in boolean;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS requested_by text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS no_show_count integer;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS amount_rooms numeric;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_id text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_full_name text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_nationality_id text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_sex text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_birth_date date;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_city text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_province text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS holder_notes text;
ALTER TABLE fns_reservations ADD COLUMN IF NOT EXISTS trip_reason_id text;
COMMENT ON COLUMN fns_reservations.company IS 'empresa: the company or travel agency the booking is for (nombre); company_id, code, tax id, type, email and city with it';
COMMENT ON COLUMN fns_reservations.group_booking IS 'grupal: part of a group';
COMMENT ON COLUMN fns_reservations.walk_in IS 'pasante: a walk-in (booking_type ''pasante'')';
COMMENT ON COLUMN fns_reservations.requested_by IS 'solicitado_por: the person who asked for the booking';
COMMENT ON COLUMN fns_reservations.created_by IS 'FNS user id who created it; names in fns_master_items kind = ''usuarios''';
COMMENT ON COLUMN fns_reservations.amount_rooms IS 'importes.habitaciones: the rooms'' share of the total';
COMMENT ON COLUMN fns_reservations.holder_notes IS 'observaciones of the holder';
COMMENT ON COLUMN fns_reservations.holder_nationality_id IS 'FNS country id; names in fns_master_items kind = ''paises''';

ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room_type text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room_room_type_id text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS room_room_type text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS offer text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS meal_plan text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS comment text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS no_show boolean;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS no_show_charge text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS closed boolean;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS status_code text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS children integer;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS children_price numeric;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS total numeric;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS checked_in_at timestamp;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS checked_out_at timestamp;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS block_id text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS account_id text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS channel_detail_id text;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS daily_prices jsonb;
ALTER TABLE fns_reservation_rooms ADD COLUMN IF NOT EXISTS cleaning jsonb;
COMMENT ON COLUMN fns_reservation_rooms.room_type IS 'th_nombre: the room type booked (room_type_id)';
COMMENT ON COLUMN fns_reservation_rooms.room_room_type IS 'habitacion_th_nombre: the type of the room assigned (can differ from the type booked: an upgrade)';
COMMENT ON COLUMN fns_reservation_rooms.offer IS 'oferta_nombre: the rate (offer) booked';
COMMENT ON COLUMN fns_reservation_rooms.meal_plan IS 'regimen_nombre: meal plan, e.g. Alojamiento y desayuno';
COMMENT ON COLUMN fns_reservation_rooms.comment IS 'client_comentary: the booking''s note for this room, e.g. ''2 Adultos''';
COMMENT ON COLUMN fns_reservation_rooms.status_code IS 'FNS status code of the room line (status), as FNS gives it';
COMMENT ON COLUMN fns_reservation_rooms.total IS 'importes.total: this room''s amount';
COMMENT ON COLUMN fns_reservation_rooms.daily_prices IS 'desglosePrecioDiario: price per night, when FNS sends it';
COMMENT ON COLUMN fns_reservation_rooms.cleaning IS 'limpieza: housekeeping for the room, when FNS sends it';

ALTER TABLE fns_reservation_guests ADD COLUMN IF NOT EXISTS province text;
ALTER TABLE fns_reservation_guests ADD COLUMN IF NOT EXISTS preferences text;
COMMENT ON COLUMN fns_reservation_guests.preferences IS 'preferencias: the guest''s preferences and notes';

-- Point-of-sale lines per ticket (ventas/pos.php with tipo 1 adds "cuenta", the ticket number).
-- Older databases: the ticket joins the key (rows imported per day have ticket_id ''), and their
-- tax, which added up tax rates, is cleared (impuesto is the rate; tax is now the amount).
ALTER TABLE fns_pos_sales ADD COLUMN IF NOT EXISTS ticket_id text NOT NULL DEFAULT '';
ALTER TABLE fns_pos_sales ADD COLUMN IF NOT EXISTS tax_rate numeric;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
                   WHERE i.indrelid = 'fns_pos_sales'::regclass AND i.indisprimary AND a.attname = 'ticket_id') THEN
        ALTER TABLE fns_pos_sales DROP CONSTRAINT IF EXISTS fns_pos_sales_pkey;
        ALTER TABLE fns_pos_sales ADD PRIMARY KEY (hotel_id, pos_id, sale_date, ticket_id, recipe_id);
        UPDATE fns_pos_sales SET tax = NULL WHERE ticket_id = '';
    END IF;
END $$;
COMMENT ON COLUMN fns_pos_sales.ticket_id IS 'cuenta: the ticket (Gastro account) number, e.g. 75808; '''' for lines imported before tickets were (per day only)';
COMMENT ON COLUMN fns_pos_sales.value IS 'valor: the price charged for these items, tax included';
COMMENT ON COLUMN fns_pos_sales.tax IS 'Tax included in value (value - value / (1 + tax_rate / 100))';
COMMENT ON COLUMN fns_pos_sales.tax_rate IS 'impuesto: the tax rate in percent, e.g. 8.00';
COMMENT ON TABLE fns_pos_sales IS 'FNS point-of-sale (Gastro: restaurants, bars) items sold per ticket, day and outlet: product (recipe) code and name, quantity, value (tax included), tax and tax rate, cost. Daily or product totals: sum over tickets. Outlet names: fns_master_items kind = ''pv''. A whole ticket (with tip, invoice, payment): v_fns_gastro_tickets.';
WITH first_time AS (
    INSERT INTO fns_schema_changes (name) VALUES ('pos-per-ticket-2026-12') ON CONFLICT DO NOTHING RETURNING name
)
DELETE FROM fns_sync_steps WHERE step = 'pos' AND EXISTS (SELECT 1 FROM first_time);

-- Gastro (restaurants, bars) per ticket (ventas/produccion.php, fuente gastro, grouped by day,
-- outlet, ticket, user and cost centre). ventas/pos.php only has the products sold per day.
CREATE TABLE IF NOT EXISTS fns_pos_tickets (
    hotel_id    integer NOT NULL REFERENCES hotels ON DELETE CASCADE,
    sale_date   date NOT NULL,
    pos_id      text NOT NULL,   -- outlet; names in fns_master_items kind = 'pv'
    ticket_id   text NOT NULL,   -- the ticket number, e.g. 75808
    user_id     text NOT NULL,   -- who rang it up (FNS Gastro user id)
    cc_id       text NOT NULL,   -- cost centre; names in fns_master_items kind = 'cc' (e.g. Restaurante, Propina)
    subcc_id    text NOT NULL,   -- sub cost centre ('' when none), e.g. food or drinks
    amount      numeric,         -- net of tax, in the hotel's currency
    PRIMARY KEY (hotel_id, sale_date, pos_id, ticket_id, user_id, cc_id, subcc_id)
);
COMMENT ON TABLE fns_pos_tickets IS 'FNS Gastro (restaurant, bar) sales per ticket: day, outlet, ticket number, user who rang it up and amount net of tax by cost centre and sub cost centre (tips are their own cost centre). The products of each ticket: fns_pos_sales (ticket_id). For one ticket with its total, tax, tip, invoice, payment method and customer: v_fns_gastro_tickets.';

CREATE INDEX IF NOT EXISTS idx_fns_pos_tickets_hotel_ticket
    ON fns_pos_tickets (hotel_id, ticket_id);
CREATE INDEX IF NOT EXISTS idx_fns_pos_sales_hotel_ticket
    ON fns_pos_sales (hotel_id, ticket_id)
    WHERE ticket_id <> '';
CREATE INDEX IF NOT EXISTS idx_fns_accounting_gastro_ticket
    ON fns_accounting_entries (hotel_id, book, origin, (substr(operational_ref, 2)))
    WHERE origin = 'gastro' AND operational_ref LIKE 'G%';

-- One row per Gastro ticket: the ticket report plus its accounting (production: amounts by line,
-- tax and tip; invoices; payments). Direct base-table ids + NOT MATERIALIZED CTEs allow
-- PostgreSQL to push hotel_id / ticket_id filters into the indexes above.
DROP VIEW IF EXISTS v_fns_gastro_tickets;  -- its columns change between versions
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

-- Row-level security: the same per-hotel access as the other tables (04_hotel_access.sql).
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['fns_master_items', 'fns_revenue_daily', 'fns_production_cc',
                             'fns_production', 'fns_sales_reservations', 'fns_sales_reservation_days',
                             'fns_pos_sales', 'fns_accounting_entries', 'fns_accounting_lines',
                             'fns_third_parties', 'fns_reservations', 'fns_reservation_rooms', 'fns_reservation_guests',
                             'fns_pos_tickets',
                             'fns_room_blocks', 'fns_availability', 'fns_rates', 'fns_sync_runs'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS hotel_access ON %I', t);
        EXECUTE format('CREATE POLICY hotel_access ON %I FOR SELECT '
                       'USING (hotel_id = ANY ((SELECT allowed_hotel_ids())::integer[]))', t);
    END LOOP;
END $$;

-- The model's role reads reporting data without direct guest contact PII columns or sync logs.
GRANT SELECT ON fns_master_items, fns_exchange_rates, fns_revenue_daily, fns_production_cc,
    fns_production, fns_sales_reservation_days, v_fns_reservation_revenue,
    fns_pos_sales, fns_accounting_entries, fns_accounting_lines,
    fns_reservation_rooms, fns_room_blocks, fns_availability,
    fns_rates, fns_pos_tickets, v_fns_gastro_tickets TO pms_readonly;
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
REVOKE ALL ON fns_sync_runs FROM pms_readonly;

-- v_daily_kpis (02_views.sql) plus the FNS hotels' days from fns_revenue_daily, so get_kpis and
-- the reporting queries cover them too. The first part is the same as in 02_views.sql. FNS hotels
-- have no F&B/spa/other split by day here (NULL); see fns_production_cc.
CREATE OR REPLACE VIEW v_daily_kpis WITH (security_invoker = true) AS
WITH dates AS (
    SELECT h.id AS hotel_id, d::date AS stay_date
    FROM hotels h
    CROSS JOIN system_settings s
    CROSS JOIN generate_series(s.data_start,
        (SELECT max(stay_date) FROM reservation_nights), interval '1 day') d
),
inventory AS (
    SELECT hotel_id, count(*) AS rooms_available
    FROM rooms WHERE status = 'in_service' GROUP BY hotel_id
),
sold AS (
    SELECT r.hotel_id, n.stay_date, count(*) AS rooms_sold, sum(n.rate) AS room_revenue
    FROM reservation_nights n
    JOIN reservations r ON r.id = n.reservation_id
    WHERE r.status IN ('confirmed', 'checked_in', 'checked_out')
    GROUP BY r.hotel_id, n.stay_date
),
ancillary AS (
    SELECT r.hotel_id, (c.posted_at AT TIME ZONE h.timezone)::date AS stay_date,
           sum(c.amount) FILTER (WHERE c.department = 'fnb')     AS fnb_revenue,
           sum(c.amount) FILTER (WHERE c.department = 'spa')     AS spa_revenue,
           sum(c.amount) FILTER (WHERE c.department NOT IN ('room', 'fnb', 'spa')) AS other_revenue
    FROM folio_charges c
    JOIN folios f ON f.id = c.folio_id
    JOIN reservations r ON r.id = f.reservation_id
    JOIN hotels h ON h.id = r.hotel_id
    WHERE c.department <> 'room'
    GROUP BY 1, 2
)
SELECT d.hotel_id,
       h.code AS hotel_code,
       d.stay_date,
       d.stay_date < s.business_date AS is_actual,
       i.rooms_available,
       coalesce(so.rooms_sold, 0) AS rooms_sold,
       round(coalesce(so.rooms_sold, 0)::numeric / i.rooms_available, 4) AS occupancy,
       round(coalesce(so.room_revenue / nullif(so.rooms_sold, 0), 0), 2) AS adr,
       round(coalesce(so.room_revenue, 0) / i.rooms_available, 2) AS revpar,
       coalesce(so.room_revenue, 0) AS room_revenue,
       coalesce(a.fnb_revenue, 0) AS fnb_revenue,
       coalesce(a.spa_revenue, 0) AS spa_revenue,
       coalesce(a.other_revenue, 0) AS other_revenue,
       coalesce(so.room_revenue, 0) + coalesce(a.fnb_revenue, 0)
         + coalesce(a.spa_revenue, 0) + coalesce(a.other_revenue, 0) AS total_revenue
FROM dates d
JOIN hotels h ON h.id = d.hotel_id
JOIN inventory i ON i.hotel_id = d.hotel_id
CROSS JOIN system_settings s
LEFT JOIN sold so ON so.hotel_id = d.hotel_id AND so.stay_date = d.stay_date
LEFT JOIN ancillary a ON a.hotel_id = d.hotel_id AND a.stay_date = d.stay_date
UNION ALL
SELECT f.hotel_id,
       h.code,
       f.stay_date,
       f.stay_date < (now() AT TIME ZONE h.timezone)::date,
       f.rooms_total::bigint,
       coalesce(f.rooms_sold, 0)::bigint,
       round(coalesce(f.rooms_sold, 0)::numeric / nullif(f.rooms_total, 0), 4),
       round(coalesce(f.room_revenue / nullif(f.rooms_sold, 0), 0), 2),
       round(coalesce(f.room_revenue, 0) / nullif(f.rooms_total, 0), 2),
       coalesce(f.room_revenue, 0),
       NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
FROM fns_revenue_daily f
JOIN hotels h ON h.id = f.hotel_id
WHERE f.rooms_total > 0;

COMMENT ON VIEW v_daily_kpis IS 'Per hotel per stay date: rooms_available, rooms_sold, occupancy (0-1), adr, revpar, room/fnb/spa/other/total revenue in the hotel''s currency. is_actual=false rows are on-the-books future business. For periods, aggregate rooms_sold, room_revenue and rooms_available and recompute ratios; never average daily occupancy/adr. Hotels imported from FNS (fns_revenue_daily) have NULL fnb/spa/other/total revenue: use fns_production_cc for revenue by cost centre.';
GRANT SELECT ON v_daily_kpis TO pms_readonly;
