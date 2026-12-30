# Hotel Super Intelligence

A chatbot website that answers questions about a hotel property-management-system (PMS)
database and generates spreadsheets, charts, PowerPoint decks and PDF/Word reports.
See [docs/design.md](docs/design.md) for the full design.

**Status:** the sample PMS database, the MCP server that exposes it, the Claude agent API, the
chat website (English and Spanish, light and dark), charts, Excel, PowerPoint and PDF/Word
generation, website sign-in, per-hotel access, and sign-in so people can connect the MCP server
from ChatGPT, Claude and other AI apps. Next: an evaluation set of sample questions with known
answers.

## Quick start

```bash
cp .env.example .env         # then set ANTHROPIC_API_KEY
docker compose up -d db      # Postgres 16 with the pms schema and read-only role
docker compose run --rm seed # load ~2 years of synthetic data (~1 minute)
docker compose up -d         # MCP server, Claude agent API and the website
```

Open http://localhost:5050 and ask a question. Services:

| Service | URL |
|---|---|
| Website | http://localhost:5050 |
| Agent API | http://localhost:7001/api/chat |
| MCP server | http://localhost:7070/mcp |
| Postgres | `postgresql://pms_readonly:pms_readonly@localhost:5432/pms` |

Or ask from the command line:

```bash
curl -N http://localhost:7001/api/chat -H 'content-type: application/json' \
  -d '{"message": "How did occupancy and ADR compare across the three hotels last quarter?"}'
```

Set `PMS_DB_PORT` / `PMS_MCP_PORT` / `PMS_AGENT_PORT` / `PMS_WEB_PORT` to use other ports.

## Sample data

Three fictional hotels (all EUR):

| Code | Hotel | City | Stars | Rooms |
|---|---|---|---|---|
| LIS | Tagus Riverside Hotel | Lisbon | 4 | 220 |
| BCN | Eixample Grand Hotel | Barcelona | 5 | 180 |
| OPO | Douro Plaza Hotel | Porto | 4 | 200 |

- **Business date** 2026-10-17 (`pms.system_settings`). Stays before it are actuals; the
  following 180 days hold on-the-books bookings, for pickup / pace analysis.
- **History** of 730 days: ~174k reservations, ~450k room nights, ~750k folio charges,
  ~400k housekeeping tasks, ~30k reviews.
- **Realistic patterns:** seasonality per city, weekday/weekend demand and pricing,
  channel-specific lead times and cancellation rates, corporate mid-week demand,
  non-refundable plans, no-shows, repeat guests and loyalty tiers, room-level inventory
  with no double bookings.

Generation is deterministic for a given `--seed`. Options:

```bash
python db/seed.py --help
python db/seed.py --reset --business-date 2026-10-17 --history-days 730 --future-days 180
```

## Schema

Tables in schema `pms`: `hotels` (with `alojamiento_id` and `pms_id`, the hotel's IDs in other
systems: unique whole numbers above 0), `room_types`, `rooms`, `rate_plans`, `guests`,
`companies`, `travel_agents`, `reservations`, `reservation_nights`, `folios`,
`folio_charges`, `payments`, `staff`, `housekeeping_tasks`, `reviews`, `system_settings`.

Reporting views (KPI definitions live in their `COMMENT`s):

- `v_daily_kpis` — per hotel per date: rooms available/sold, occupancy, ADR, RevPAR, revenue by department.
- `v_pickup` — one row per booked room night with booking/cancellation dates, for pace reports.
- `v_channel_mix` — per hotel, arrival month and channel: volume, cancellations, room nights, ADR, lead time.
- `v_guest_stays` — per guest: stays, nights, spend, first/last stay.

The `pms_readonly` role has `SELECT` only, read-only transactions and a 15 s statement timeout;
the MCP server connects with it.

## FNSrooms import

`fns_sync/` imports real hotels (Fragata, and any other added in the Admin page) from the
[FNSrooms PMS API](https://ms.fnsmanager.com/api-doc/pms/) every night, and the assistant answers
questions about them next to the sample hotels. It calls all
13 read methods of the API and stores their data in `fns_*` tables (`db/init/06_fns.sql`, every
column documented in the database), with the same per-hotel access as the rest: users see Fragata
only when an administrator assigns it to them.

| FNS method | Stored in | Each night |
|---|---|---|
| Master data (`maestros/alojamiento`) | `fns_master_items`: room types, cost centres, offers, channels, segments, agencies, outlets... | all lists |
| Exchange rates (`maestros/cambio`) | `fns_exchange_rates` | last 7 days |
| Revenue report (`ventas/revenue`) | `fns_revenue_daily`: rooms, occupancy, ADR, RevPAR, arrivals, guests, cancellations; also in `v_daily_kpis` and `get_kpis` | last 7 days and the next 365 (on the books) |
| Production by cost centre (`ventas/produccion_cc`) | `fns_production_cc` | last 7 days |
| Production by channel (`ventas/produccion`) | `fns_production`: the history as one period (the report has no dates), then one row per day | last 7 days, one call per day |
| Production by reservation (`custom/ventas1`) | `fns_sales_reservations`, `fns_sales_reservation_days`, `v_fns_reservation_revenue` | last 7 days and the next 90 |
| Point-of-sale sales (`ventas/pos`, `tipo` 1: each line with its ticket, `cuenta`) | `fns_pos_sales` (the products of each ticket) | last 7 days |
| Point-of-sale tickets (`ventas/produccion`, `fuente` gastro, by ticket) | `fns_pos_tickets`; one row per ticket with its accounting in `v_fns_gastro_tickets` | last 7 days |
| Payments, invoices, accounting production (`contabilidad/*`) | `fns_accounting_entries`, `fns_accounting_lines`, `fns_third_parties` | last 7 days |
| Reservations (`reservas/listado`) | `fns_reservations`, `fns_reservation_rooms` (with the room assigned), `fns_reservation_guests` | the last 7 days (all, cancelled and modified); the "all" search matches the stay, so rooms assigned at check-in are picked up |
| Room blocks (`reservas/bloqueos`) | `fns_room_blocks` | last 7 days and the next 90 |
| Availability and rates (`disponibilidad/consulta`) | `fns_availability`, `fns_rates` | the next 180 days |

The first import loads `FNS_BACKFILL_DAYS` (365) of history instead of 7 days, the most asked-about
data (revenue, reservations) first. Each method reads its whole range in one call, except
reservations, blocks and availability (the API allows 30 days per call): about 50 calls for a year. When the API
rejects a long range or doesn't answer it in time, that range is read again in 30-day parts. Amounts are in
the hotel's currency, net of tax. Every run is logged in `fns_sync_runs` with each call's dates, rows
and errors; a failing call doesn't stop the others, and wrong credentials stop the run. When the API
stops answering (3 calls in a row), the run stops and tries again `FNS_RETRY_MINUTES` (60) later,
resuming with the steps whose history isn't loaded yet; `fns_sync status` lists them.

**Add hotels in the website.** In **Admin → FNS import**, an administrator adds a hotel with
the same details Fragata needs: its FNS alojamiento ID (and central ID, PMS ID and `zona` if it has
them), its web service URL if it isn't the server's (`FNS_BASE_URL`),
its name and short code for the reports, city, country, time zone, currency (FNS currency ID and
code; empty: taken from its accounting), the daily import time and how much history to load. Its
FNS user and password are optional: left empty, the account in `.env` (`FNS_USER`,
`FNS_PASSWORD`) is used; entered, the password is saved encrypted with `FNS_SECRET_KEY` and never
shown again. **Check connection** asks FNS for the hotel's room types before anything is saved.

The web service URL is only the start of the address, e.g. `https://ms2.fnsmanager.com`: the importer
adds each method's path (`/v1/ventas/revenue.php`...). The FNS account is sent to it, so it must be an
`https` address on `fnsmanager.com`, or the server's own `FNS_BASE_URL`. **Set URL for several hotels**
gives the same URL to the hotels ticked, or takes them back to the server's when left empty.

**FNS's new web services.** A hotel with a `zona` *and* its own web service URL is on FNS's new web
services ([documentation](https://ms2.fnsmanager.com/docs/), sign-in needed). From that URL come its
reservations, accounting (payments, invoices, production entries), master data and exchange rates.
The new services don't have the revenue report, availability and rates, room blocks, production by
channel or cost centre, sales by reservation, or the POS report with product names and costs: these
still come from `FNS_BASE_URL`, with the same account, so that server must keep serving the hotel.
Both fill the same tables (`fns_sync/fns_sync/ms2.py` translates). `python -m fns_sync check --hotel
CODE` tries every method and shows which address answered.

Within a minute the importer starts the new hotel's first import: its whole history, as Fragata's
first import did, then a daily import at its time (hotel time), refreshing the last 7 days and the
next ones on the books. Hotels are imported one at a time (a new hotel's history can take an hour
or more; the others wait their turn). Each hotel's card shows its state (importing, waiting to
start, up to date, paused), and while an import runs, a progress bar with the step it is on, the
API calls made of those planned, the rows saved and any failed calls; then its history (how many
of its 8 parts are loaded and from which day), the next import, the last import's result with its
errors, and the recent imports. **Import now** runs it again at once and **Pause** stops the
daily imports. The hotel appears in the Admin page's user list after its first import starts:
tick it for the users who should see it.

**Import log.** **Admin → Import log** lists everything the importer logged, newest first:
each FNS API call (information when FNS answered, a warning when the import goes on without it,
e.g. a list FNS doesn't offer or a day without an exchange rate, failed otherwise) with the curl
command that made it and what FNS answered, and each import's result. Filter by dates, hotel,
status (failed, warning, information) and text above the grid, or with the funnel in a column's
header (it's the same filter in both places); click a header to sort the whole log by it. Open a
line to see and copy its command and output. The command reads the FNS account from `.env` (`set -a; source .env; set +a` first), so
the password is never in the log. Lines are kept `FNS_LOG_DAYS` (90) days in `fns_sync_log`; of a
successful answer the first 2,000 characters are kept, of a failed one 20,000.

**Which days are imported.** **Admin → Imported days** lists every past day of each hotel as imported,
partial, failed or not imported, with the web services it is missing; open a day to see each web
service, when it was imported and why it failed. Filter by dates, hotel, status and web service. A day
is imported when all 11 web services asked for by dates answered and were saved (an answer without data
counts); today isn't listed, as it isn't over. The importer keeps this in `fns_sync_days`; what earlier
imports did is worked out once from `fns_sync_runs`.

**Import days** there asks for a range, separate dates or a month (366 days at most, one or more
hotels). Days already imported are skipped, and partial ones only get what they are missing, or all of
it is imported again and replaced; when a web service fails, its data from before stays. The importer
takes these requests (`fns_import_requests`) before the daily imports, one hotel at a time, and they can
be cancelled. Production by channel is one call per day; when the day is inside the history, stored as
one total, the rest of that period is read again too, so the totals still add up. **All missing days**
asks for every day not fully imported since a date, or since each hotel's history starts, in requests of
at most a year; the daily imports that are due go in between them.

**Database updates.** Each time the app starts (`docker compose up -d`), the one-shot service `db-update`
applies the changes of `db/init/06_fns.sql` and `07_security_and_perf.sql` to an existing database
(`db/update.sh`); applying them again changes nothing. If it can't, the app starts without what is new,
and `docker compose logs db-update` says why.

**Set it up** (on the computer that runs Docker; the credentials stay in its `.env`):

1. Add the FNS account FNSrooms gave you and a key for the passwords saved per hotel to `.env`,
   and turn the importer on (`scripts/deploy_ubuntu.sh` does this for you):

   ```bash
   FNS_USER=...
   FNS_PASSWORD=...
   FNS_SECRET_KEY=...               # e.g. the output of: openssl rand -hex 32
   COMPOSE_PROFILES=fns
   ```

   A hotel can also come from `.env` (`FNS_CENTRAL_ID`, `FNS_ALOJAMIENTO_ID`, `FNS_TIMEZONE`,
   `FNS_CURRENCY`, `FNS_HOTEL_NAME`, `FNS_HOTEL_CODE`...): it is added to the list on the
   importer's first start (an existing installation's Fragata keeps its data and history), and
   from then on it's edited in the Admin page.

2. Start it, then add hotels in **Admin → FNS import**:

   ```bash
   docker compose up -d --build
   docker compose logs -f fns-sync                                   # follow the imports
   docker compose run --rm fns-sync python -m fns_sync status        # the last imports
   ```

3. To check the API by hand (each method once for yesterday and today; only the structure of the
   answers is shown, no guest data): `docker compose run --rm fns-sync python -m fns_sync check
   --hotel FRA`.

4. In the website's **Admin** page, tick the hotel (e.g. Fragata, code `FRA`) for the users who
   should see it.

To import again from the command line: `docker compose run --rm fns-sync python -m fns_sync run
--hotel FRA` (`--backfill` reloads
the history; `--only revenue,reservations` limits the steps). Don't reseed the sample data with
`db/seed.py --reset` afterwards: it empties all hotels, Fragata included (the next import reloads
it).

**Active bookings as a file.** `scripts/fns_active_bookings.sh usuario@servidor` (from your
computer) writes `reservas_activas_YYYYMMDD.csv` with each active booking of the active hotels in
the Admin page: hotel, guest name, booking number, check-in date and email, straight from the FNS
API (reservas/listado, estado `activas`, the holder's details). FNS takes 30 days per call, and
finds bookings by the day they were made for past dates but by their stay for future ones: it looks
at those made in the last `--created-days` (365), then walks forward from today until 4 windows in a
row bring no new booking, and keeps the stays that haven't ended (arriving today or later, or staying
now); `--hotel CODE` limits it to one hotel. A hotel FNS refuses (e.g. reservations need its central ID) is named on the screen and
left out; the others are in the file. On the server itself: `docker compose --profile fns run --rm
-T fns-sync python -m fns_sync bookings > activas.csv`. The file has guests' emails: keep it private.

**Load an earlier period** (e.g. the rest of a year before the loaded history) with `history`. It
reads each method's whole range in one call where the API allows it (reservations and exchange
rates in 30-day parts), and `--pause` sets the seconds between calls (default `FNS_PAUSE`, 1).
`--plan` only lists the calls and the estimated time. `--to` defaults to the day before the loaded
history; rows already there are updated, not duplicated. Stop the daily import while it runs:

```bash
docker compose --profile fns stop fns-sync
docker compose --profile fns run --rm fns-sync python -m fns_sync history --from 2025-01-01 --plan
docker compose --profile fns run --rm fns-sync python -m fns_sync history --from 2025-01-01 --pause 30
docker compose --profile fns start fns-sync
```

## MCP server

`mcp_server/` is an [MCP](https://modelcontextprotocol.io) server that gives an LLM read-only
access to the database. Tools:

| Tool | Purpose |
|---|---|
| `describe_schema(table?)` | Business date, data range, hotels, and every table/view with column types and meanings. Also available as the `pms://schema` resource. |
| `run_sql(query, preview_rows=100)` | One read-only `SELECT`/`WITH` query. The full result (up to 50k rows) is stored as a dataset; returns its `dataset_id`, columns, row count and a preview. |
| `get_kpis(start, end, hotels?, granularity, by_hotel)` | Occupancy, ADR, RevPAR and revenue by day/week/month/quarter/year, with ratios aggregated correctly. |
| `get_dataset(dataset_id, offset, limit)` | Page through a stored result. |
| `get_overview(hotel?, period)` | Today's key figures per hotel (the website's home screen): occupancy today, arrivals and departures, ADR, RevPAR and room revenue for a period (mtd, last_month, last_7, last_30, ytd), the next 30 days on the books, each against the same days a year earlier, and alerts. |
| `make_chart(dataset_id, title, chart_type, x, y, series?, trend?, y2?, spec?, ...)` | Any analytic chart, drawn with [Vega-Lite](https://vega.github.io/vega-lite/): line, area, bar (grouped, stacked, horizontal), scatter, pie, donut, heatmap, histogram, box plot, with optional trend lines (linear, moving average) and a second measure on its own axis; anything else as a Vega-Lite spec over the dataset. Shown interactively in the chat and saved as a PNG; returns a `chart_id` for decks and reports. |
| `make_spreadsheet(title, sheets)` | Excel workbook, one sheet per dataset, with number formats, frozen headers, filters and an About sheet listing each sheet's source query. |
| `make_presentation(title, slides, subtitle?)` | 16:9 PowerPoint deck: title slide, then KPI tiles, charts (with optional takeaways), tables and bullet slides, each with a source footer. |
| `make_report(title, sections, format)` | PDF or Word report: sections with headings, narrative, KPI tiles, charts and tables. |
| `read_uploaded_file(file_id, sheet?, ...)` | Reads a file the user attached in the chat: a workbook's layout (cells, formulas, merged ranges, number formats), the text of a document, presentation, CSV or text file, or a picture of an image, a scanned PDF or a document's pages. |
| `fill_spreadsheet(file_id, writes)` | A report in the layout of an attached spreadsheet: an Excel copy with labels and dataset values written into its cells, keeping its formatting, formulas and other sheets. |

### Attached files

In the chat, the paperclip (or drag and drop, or paste) attaches up to 5 files to a message, up to
10 MB each:

- **Images** of any usual kind: PNG, JPEG, GIF, WebP, HEIC, AVIF, TIFF, BMP, SVG, PSD and others.
- **Text**: TXT, CSV, TSV.
- **Office**: PDF, Word, Excel and PowerPoint, including the old `.doc`, `.xls` and `.ppt`, and RTF.
- **LibreOffice** (`.odt`, `.ods`, `.odp`) and **Apple** (`.pages`, `.numbers`, `.key`).
- **Google Docs, Sheets and Slides**, by their link: with the paperclip, or written in the message.

For example, attach last month's Excel report and ask for "this report for November": the assistant
reads the layout, queries the PMS for the same figures and returns a copy of the workbook filled in,
with its formatting and formulas kept (always as Excel, also when the file came from Numbers,
LibreOffice or Google Sheets). Charts and images inside an uploaded workbook are not carried over to
the filled copy. Files are recognized by their content, not just their name; password-protected ones
can't be read.

Google files must be shared with "Anyone with the link": the agent downloads a copy without signing
in to Google, only from Google's servers, so its host needs outbound HTTPS to `docs.google.com` and
`*.googleusercontent.com`. A saved or scheduled report that links to a Google file reads it again on
every run. Other attachments aren't kept, except the template a scheduled task fills, which it keeps a
copy of.

Files belong to the user who attached them, are kept for 24 hours under `uploads/` in the artifacts
volume (shared by the agent, which receives them, and the MCP server, which reads them), and are
never served for download. The MCP image includes LibreOffice, which converts the formats that Python
can't read, one file at a time, with macros and links to other files or websites turned off.

The document tools read every number from stored datasets (by `dataset_id` and column), never
from text the model types, so the numbers in a file always match the query. Charts are Vega-Lite
specs filled with the dataset's rows: a spec from the model may not carry data of its own or load
anything from a URL, and it is drawn as a PNG on the server (vl-convert) and interactively in the
website (vega-embed, with expressions interpreted rather than compiled and network loads
blocked). They follow a validated colour-blind-safe palette in light and dark. Generated files go to `PMS_ARTIFACTS_DIR`, a volume shared with the
agent, which serves them for download, and expire after 24 hours. The chart and document tools take
`language` (`en`, or `es` for Latin American Spanish) for the dates, column headers and source
lines they add.

Safety: queries are parsed with sqlglot and rejected unless they are a single read query (no
data-modifying CTEs, `SELECT INTO`, `FOR UPDATE`, `pg_sleep`, file-access or SQL-executing
functions). They then run in a `READ ONLY` transaction with a 15 s timeout as `pms_readonly`,
which only has `SELECT` privileges.

### Per-hotel access

`PMS_HOTEL_ACCESS` decides which hotels each user sees, and PostgreSQL enforces it with row-level
security (`db/init/04_hotel_access.sql`), so it holds for every tool and every query the model
writes, including views and tables that reach a hotel only through a reservation (nights, folios,
charges, payments, reviews, guest profiles):

```bash
PMS_HOTEL_ACCESS="ann@hotel.example = LIS,OPO; @lisbon.example = LIS; * = *"
```

Rules are `email = codes`, `@domain = codes` or `* = codes` (everyone else); the most specific
match wins and `*` as the codes means all hotels. Unset, everyone sees every hotel; set, anyone with
no matching rule sees none. Users are the people signed in to the Claude connector or the website;
local use (stdio, or HTTP without sign-in) and the website without sign-in count as `*`.

How it works: each query runs in a transaction that sets `pms.allowed_hotels` to the user's hotels,
and the policies on the tables (and `security_invoker` views) only return those hotels' rows.
Queries can't change the setting: the server runs user SQL as a single prepared statement (so no
`SET` can follow), and `set_config()` is revoked from everyone but superusers. Connecting as
`pms_readonly` without the setting shows no hotel data. To add this to a database created before
this script existed:

```bash
docker compose exec -T db psql -U pms -d pms < db/init/04_hotel_access.sql
```

For website users to get their own hotels, the MCP server must know who they are: set
`PMS_MCP_SERVICE_TOKEN`. With `PMS_PUBLIC_URL` unset, that makes the MCP server private to the
website's agent (other HTTP clients get 401), and the agent passes on the signed-in user.

With website user accounts (below), set `PMS_USER_DIRECTORY=true` instead of `PMS_HOTEL_ACCESS`:
the hotels each account is assigned in the Admin page decide, administrators see every hotel, and
anyone else (unknown, deactivated, or no signed-in user) sees no hotel data.

### Use it from Claude

Claude Code, against the Docker service:

```bash
claude mcp add --transport http pms-reports http://localhost:7070/mcp
```

Claude Desktop (stdio), in `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "pms-reports": {
      "command": "python",
      "args": ["-m", "pms_mcp"],
      "env": {
        "PYTHONPATH": "/path/to/pmsmcprpts/mcp_server",
        "PMS_DATABASE_URL": "postgresql://pms_readonly:pms_readonly@localhost:5432/pms"
      }
    }
  }
}
```

Run it locally with `pip install -r mcp_server/requirements.txt`, then
`python -m pms_mcp --help` from `mcp_server/`.

### Connect from ChatGPT, Claude and other apps

Anyone you allow can add the MCP server as a **custom connector** in their own AI app: ChatGPT,
Claude (web, desktop, mobile), Cursor, VS Code / GitHub Copilot, Gemini CLI, or any client that
speaks remote MCP with OAuth. They ask in their own chats, and their own plan pays for the model;
your Anthropic API key isn't used. Your machine only runs the queries and builds the files.

How it works: with `PMS_PUBLIC_URL` set, the MCP server is an OAuth 2.1 authorization server with
dynamic client registration and PKCE (what these apps expect). It hands the actual sign-in to an
OpenID Connect provider (here Google), then checks your allowlist.

The address must be public HTTPS and **must not change** (apps register against it), so use a
Cloudflare **named** tunnel on your domain, or the bundled Caddy proxy on a server with ports 80/443
open. A quick tunnel won't do.

#### 1. Google sign-in (free)

1. In [Google Cloud Console](https://console.cloud.google.com/), create or pick a project.
2. **APIs & Services → OAuth consent screen**: choose *External*, fill in the app name and your email.
   The default scopes (`openid`, `email`, `profile`) need no review. While the app is in *Testing*,
   add each person as a **test user** (up to 100), or click *Publish app* to let any Google account
   reach the sign-in page; your allowlist still decides who gets in.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**, type *Web application*.
   Under *Authorized redirect URIs* add `https://mcp.yourdomain.com/oauth/callback`. To also use
   Google for the website's own sign-in, add `https://reports.yourdomain.com/auth/callback` too.
4. Copy the **client ID** and **client secret**.

#### 2. Cloudflare named tunnel

1. Add your domain to Cloudflare (free plan), then go to **Zero Trust → Networks → Tunnels → Create
   a tunnel** (Cloudflared) and copy its token.
2. Under the tunnel's **Public hostnames**, add:
   - `mcp.yourdomain.com` → `http://mcp:7070` (the MCP server; it signs people in itself)
   - optionally `reports.yourdomain.com` → `http://web:5050` (the website, see "Share it with a
     Cloudflare Tunnel" for protecting it)

#### 3. Settings in `.env`

```bash
CLOUDFLARE_TUNNEL_TOKEN=...
PMS_PUBLIC_URL=https://mcp.yourdomain.com
PMS_OIDC_ISSUER=https://accounts.google.com
PMS_OIDC_CLIENT_ID=....apps.googleusercontent.com
PMS_OIDC_CLIENT_SECRET=...
PMS_ALLOWED_EMAILS=you@gmail.com,colleague@gmail.com   # and/or PMS_ALLOWED_DOMAINS=yourcompany.com
PMS_MCP_SERVICE_TOKEN=...      # openssl rand -hex 32; keeps the website's agent working
PMS_HOTEL_ACCESS=              # optional: which hotels each person sees (see Per-hotel access)
```

#### 4. Start it

```bash
scripts/share_cloudflare.sh --named              # website and MCP server
scripts/share_cloudflare.sh --named --mcp-only   # only the MCP server is published
```

The script checks these settings, starts the tunnel, waits until
`https://mcp.yourdomain.com/.well-known/oauth-authorization-server` answers, and prints the connector
address, `https://mcp.yourdomain.com/mcp`. On Windows, run `docker compose up -d` and
`docker compose --profile tunnel up -d tunnel`, then open that address in a browser to check it.

Without Cloudflare, point `mcp.yourdomain.com` at a server with ports 80 and 443 open, set
`PMS_DOMAIN=mcp.yourdomain.com` too, and run `docker compose --profile public up -d`; the bundled
Caddy gets the TLS certificate automatically.

#### 5. Each person connects

- **ChatGPT** (plans with custom connectors: Plus, Pro, Business, Enterprise, Edu): turn on
  **Developer Mode** in settings (an admin may need to allow it on a workspace), then add a custom
  connector with the URL `https://mcp.yourdomain.com/mcp` and **OAuth** authentication. ChatGPT
  registers itself and opens the Google sign-in.
- **Claude**: Settings → Connectors → *Add custom connector*, same URL, then *Connect*.
- **Cursor, VS Code, Gemini CLI and others**: add it as a remote (HTTP) MCP server with that URL; the
  browser sign-in opens on first use.

Then ask, for example: "Using PMS Reports, compare occupancy and ADR by hotel last quarter."

What users get:
- **Tools:** all eight, in their own chats.
- **Charts:** shown as images.
- **Files:** spreadsheets, decks and reports come with a download link that works for 24 hours.

Security notes:
- **Who can connect:** only accounts on the allowlist. Removing someone takes effect on their next
  request, because tokens are checked against the allowlist every time.
- **Tokens:** access tokens last 1 hour and refresh tokens 30 days. Refresh tokens rotate on use,
  and all tokens are stored hashed.
- **Privacy between users:** each person's query results and charts are visible only to them,
  and `PMS_HOTEL_ACCESS` can limit which hotels they see.
- **Download links:** signed and time-limited.
- **The website:** its agent keeps working through the service token (`PMS_MCP_TOKEN`), set
  automatically from `PMS_MCP_SERVICE_TOKEN` in Docker Compose.
- **Without sign-in:** when `PMS_PUBLIC_URL` is unset, the server runs as before, local and
  without sign-in.
- **Rate limits** per client IP over 5 minutes: 30 sign-in requests, 120 downloads and 600 MCP
  requests. Over the limit, clients get HTTP 429 with `Retry-After`. The website's service token
  is exempt. Behind Caddy or the Cloudflare tunnel, the client IP comes from `X-Forwarded-For`
  (`PMS_TRUST_PROXY=true`, set in Compose). Hosted apps such as ChatGPT call from their own
  servers, so many users can share one IP; if they hit the limit, set `PMS_RATE_LIMIT=off` and rely
  on the sign-in and allowlist.

## Agent API

`agent/` is a FastAPI service that runs Claude with the MCP server's tools.

`POST /api/chat` with `{"message": "...", "conversation_id": "...", "language": "en", "hotel": "FRA"}` (omit the id
to start a new conversation; `language` is `en` or `es` for Latin American Spanish; `hotel` is the one picked in the header) returns a
stream of server-sent events:

| Event | Data |
|---|---|
| `conversation` | `{id}`: pass it back to continue the conversation |
| `thinking` | `{text}`: summarized reasoning, streamed |
| `tool_start` | `{id, name}`: a tool call began |
| `tool_call` | `{id, name, input}`: the complete tool input (e.g. the SQL) |
| `tool_result` | `{id, name, is_error, result}`: the tool's result, tables trimmed to 50 preview rows; charts and files include their `file` (and `chart`) data |
| `ui` | `{id, activityType, content}`: an [interactive answer](#interactive-answers) so far, as A2UI 1.0 operations in `content.operations`, with `content.status` `streaming`, `ready` or `error`. Each event has all of it and takes the place of the one before with the same `id`; only the last is saved |
| `text` | `{text}`: answer text, streamed |
| `done` | `{stop_reason, usage, requests, model}`: `usage` is summed over all `requests` Claude API calls of the turn; `model` is the model that answered |
| `refusal` / `error` | `{message, ...}`: the turn failed and is not kept in the history |
| `stopped` | `{}`: someone stopped it; not kept either |
| `files`, `asked` | `{files}` attached to the question, and `{hotel, period}` it was asked about |

Every event has a number (its `id`). The answer goes on when the connection closes (a phone that sleeps,
a page that reloads): `GET /api/chat/{answer_id}?after=12` sends the events after number 12 and the rest
as they happen, up to 15 minutes after the answer ended. `answer_id` is a name the asker makes up and
sends with the question (8 to 64 letters, digits and hyphens); the same one sent twice asks once. Only
`POST /api/chat/{answer_id}/stop` ends an answer early.

Details:
- **Model:** `claude-sonnet-5-5` at `medium` effort (`PMS_CLAUDE_MODEL`, `PMS_CLAUDE_EFFORT`) until an
  administrator picks others in **Admin → AI model** (see [AI model](#ai-model)), with
  adaptive thinking and up to 40 tool steps per message (`PMS_MAX_TOOL_STEPS` in `.env`). An answer that
  runs out of steps ends with what it found and what is missing, and "continue" goes on from there. Set
  `PMS_CLAUDE_MODEL=claude-opus-5-5` for deeper analysis at about 2.4x the cost (see the live check
  measurements under Tests).
- **Prompt caching:** the system prompt, tools and conversation history are cached between steps.
  Histories are append-only so the cache stays warm. When the hotel, period or language picked
  changes the system prompt mid-conversation, the API leaves out the earlier reasoning
  (`prefix_mismatch_behavior: "drop_block"`); newer models would refuse the request otherwise.
- **Refusal fallbacks:** if Claude's safety filters decline a request, the API retries it on a
  recommended fallback model (`fallbacks: "default"`; set `PMS_SERVER_FALLBACKS=false` on
  platforms other than the Claude API). Haiku models have no fallback, so it is off for them.
- **Saved conversations:** completed turns are saved in SQLite (`PMS_CONVERSATIONS_DB`; the
  `agentdata` volume in compose): the Messages API history that continues the conversation, and
  each answer's events so the website can show it again as it was streamed. Conversations belong
  to the signed-in website user (`X-PMS-User`), or are shared when sign-in is off.

| Endpoint | |
|---|---|
| `GET /api/conversations` | `{conversations: [{id, title, updated, pinned}]}`, pinned first, then newest |
| `GET /api/conversations/{id}` | `{id, title, updated, turns: [{user, events, feedback}]}`, plus `answering: {answer_id, user}` while it answers a question |
| `PATCH /api/conversations/{id}` | `{title?, pinned?}`: rename or pin |
| `DELETE /api/conversations/{id}` | 204; 409 while it is answering |
| `GET /api/overview?hotel=&period=` | The home screen's key figures and alerts (MCP `get_overview`), kept 5 minutes per user |
| `GET /api/recommendations?language=&hotel=` | Today's three recommendations, with the user's feedback |
| `POST /api/feedback` | `{kind: "answer" \| "recommendation", ref, value: "up" \| "down" \| "done" \| null}` |
| `GET`/`PUT /api/prefs` | The daily email: `{digest, language, hotel}`, and whether it's available |
| `POST /api/digest/test` | Sends the signed-in user today's email now |
| `GET`/`POST /api/reports`, `PATCH`/`DELETE /api/reports/{id}` | Saved reports and scheduled tasks: `{title, question, hotel, period, language, schedule: none \| daily \| weekly \| monthly, weekday, time, timezone, recipients: [{channel, address}]}`; to make a chat's document again, also `conversation_id` and `document` (its file_id). `PATCH` also takes `paused` |
| `GET`/`PATCH /api/admin/ai` | Administrators: the model, effort and API key in use (masked), and the choices; `{model?, effort?, api_key?}` changes them (`api_key: ""` goes back to the `.env`'s) |
| `POST /api/admin/ai/key` | Administrators: the API key in use, in full (logged) |
| `GET`/`PATCH /api/admin/mail` | Administrators: how emails are sent (Resend's key masked) and their design; `{api_key?, from_name?, from_address?}` changes the first (`api_key: ""` removes it) |
| `PATCH /api/admin/mail/design` | Administrators: saves the design of the emails: `{design}` |
| `POST /api/admin/mail/preview`, `/test` | Administrators: an example email in a design, as HTML or sent: `{design, kind: daily \| task, language, to?}` |
| `POST /api/admin/mail/redesign` | Administrators: a design changed by Claude, not saved: `{design, instruction, language}` gives `{design, note}` |
| `POST /api/admin/ai/test` | Administrators: asks Claude a short question with the settings in use, or with the `{model?, effort?, api_key?}` sent, which aren't saved: `{ok, model, answered_by, effort, reply, error, seconds, tokens, cost}` |
| `GET /api/admin/ai/calls`, `GET /api/admin/ai/calls/{id}` | Administrators: the [log of API calls](#api-call-log), a page at a time (`page`, `size`, `sort`, `desc` and a filter for each column), and one call with its whole question and answer |
| `POST /api/reports/{id}/send` | Runs a report or task and sends it now (202; it takes a minute) |
| `GET /files/{file_id}` | Downloads a generated chart or document |

Run it locally with `pip install -r agent/requirements.txt`, then `python -m pms_agent` from
`agent/` (set `ANTHROPIC_API_KEY`, `PMS_MCP_URL` and the same `PMS_ARTIFACTS_DIR` as the MCP server).

## Website

`web/` is a Next.js chat app. Chat messages are rate-limited per user, or per IP without
sign-in (`CHAT_RATE_LIMIT`, default `20/600`: 20 messages per 10 minutes). Answers stream in as Markdown. Each tool step is a collapsible card
with its input (the SQL, or the KPI parameters) and the result table. Charts appear inline,
interactive (tooltips on every mark), fitted to the column at any width, with a "Show data" table
and a PNG download. Spreadsheets, decks and reports appear as download cards. There's a Stop button and
starter questions, and it works at phone width. It starts in light colors; the sun/moon button in the header switches to dark (remembered in the `pms_theme` cookie). A sidebar (a drawer on
phones) lists saved conversations to reopen or delete; the open one is kept in the address (`?c=…`). An answer goes on through a
reload or a lost connection (`web/lib/answer.ts`); only Stop ends it. The browser only talks
to the site's own `/api/chat` and `/api/files/{id}` routes, which proxy the agent (`AGENT_URL`).

### Home screen

The welcome screen is built for a quick morning look at one hotel (picked in the header and
remembered; the questions you ask are about it unless you name others):

- **Key figures**: occupancy today, arrivals and departures, ADR, RevPAR and room revenue for the
  period picked in the header (this month so far, last month, the last 7 or 30 days, this year so
  far; remembered, and the chat uses it for questions without dates), and the next 30 days on the
  books, each against the same days a year earlier, with
  a 14-day trend line (hidden on phones, where the six fit on one screen). Clicking one asks about
  it. A line under the greeting says how fresh the data is (the last FNSrooms import).
- **Recomendaciones del día** ("Today's recommendations"): the three actions worth the most right
  now, each with what's at stake, the figures behind it, "See the analysis", "Done" and 👍/👎 (kept
  per user). They're made with the read-only tools once a day per user, hotel and language and kept
  in the agent's database until midnight in `PMS_TIMEZONE` (default `FNS_TIMEZONE`). At
  `PMS_PREPARE_TIME` (default 05:00, after the nightly import) the agent makes them for everyone who
  looked at them in the last two weeks, so the first visit of the day doesn't wait:
  `GET /api/recommendations?language=es&hotel=FRA`.
- **Alerts**: the bell in the header lists the hotel's alerts (occupancy today 5 points or more
  below last year, ADR 5% or room revenue 10% below, less than half of the next 30 days booked),
  with a badge for the ones not seen yet; choosing one asks about it. The daily email has the same.
- **Questions to start from**, grouped by topic, including charts, Excel and presentations.

The sidebar has search, pinned conversations and day groups (rename and pin from each row), and
a short guide before the first conversation. The account menu holds colors, language, the daily
email, administration and sign-out. The message box takes dictation where the browser supports it.

### Answers

While the assistant works, a progress card says what it's doing in plain words ("Querying the
data…", "Drawing the chart…") and for how long. Finished answers show the text, charts and files;
the reasoning, each query with its results, and the token count are folded under "How I worked it
out". Each answer has Copy, Excel, PDF and 👍/👎, and the last one ends with follow-up questions to
click (the model writes them in a `suggestions` block that the website turns into buttons). Charts
open full screen, and line, bar and area charts switch between the three (the server builds each,
with the same trend line and second axis).

### Interactive answers

When an answer has several figures to take in together, or needs something chosen first, the
assistant can draw an interface in the chat: key-figure tiles, charts, tables, recommendations,
buttons and forms. It appears piece by piece while it's written, follows the site's language and
light or dark mode, and is saved with the conversation. Clicking a tile or button, or sending a form,
asks the next question. The text under it says the main figures on its own, for copying and email.

- The assistant writes it as [A2UI 1.0](https://a2ui.org), with the `show_interface` tool
  (`agent/pms_agent/genui.py`), and [CopilotKit](https://docs.copilotkit.ai) draws it with the
  site's own components (`web/app/genui.tsx`, `web/components/GeneratedSurface.tsx`). CopilotKit runs
  only in the browser, loaded with the first interface: Claude, the tools and the chat API are the
  same as for any other answer.
- An interface is checked before it's kept: one with an unknown component or a wrong value goes back
  to the assistant, which draws it again. Scheduled tasks draw none, since their answers are emailed.
- The assistant is offered nothing that loads an outside address (images, maps, HTML) and no button
  that opens one, so figures can't leave the site through an interface by themselves. A link written
  in a text works as in any other answer.
- **Adding a component:** describe its props with Zod and say when to use it in
  `web/lib/genui-catalog.ts`, give it its React component in `web/app/genui.tsx`, and run
  `npm test -- -u` in `web/`, which writes the list that the assistant reads
  (`agent/pms_agent/genui_catalog.json`). The phone app draws the same ones with its own components:
  add it to `mobile/src/components/Interface.tsx` too. The tests fail while any of them differ.

### Saved reports

"Save as report" under an answer keeps its question under a name; the sidebar's "Saved reports"
asks it again on the day's data in a new conversation. A report can also be given a schedule, which
makes it a scheduled task.

### Scheduled tasks ("Programar tareas")

A task asks the assistant for something every day, every week on one weekday, or on the 1st of every
month, and sends the answer with its charts and files attached. Tasks need sign-in and email
([Notification settings](#notification-settings) or the SMTP settings below). There are three ways to make one:

- **In the chat:** "Envía a mi correo todos los días un informe de la ocupación de los 7 días
  siguientes", or, after the assistant made a presentation, "Envíame esta presentación actualizada
  todos los domingos a las 9:00 PM". The assistant can also list, change, pause and cancel tasks
  (agent-side tools in `agent/pms_agent/tasks.py`).
- **The "Schedule" button** under an answer, and on each generated document.
- **"Scheduled tasks" in the sidebar**, which lists them with their next run and how the last one
  went. Tasks can be sent now, paused, edited and deleted there.

How they run:

- Each task has its own time and time zone (the browser's when it was made; `PMS_DIGEST_TIME` and
  `PMS_TIMEZONE` otherwise). The agent looks for due tasks every minute and runs them as their owner,
  so they only see the owner's hotels.
- A task made from an answer keeps the hotel and period it was asked about and, for a follow-up
  question, the questions before it. They are in the request, where they can be edited.
- A task made from a document keeps how it was made: the queries, charts and layout, and a copy of
  the attached template if it was filled from one. Each run makes it again with the same structure
  and current figures. A run that doesn't produce the document counts as failed.
- A failed run is tried twice more, 10 minutes apart. Then the task waits for its next time, and its
  card says what went wrong.
- Recipients are the user's own email and any other emails or WhatsApp numbers they add (up to 10;
  WhatsApp numbers in international format). Each task is asked once and sent to everyone.

WhatsApp is **simulated** until a provider is added: `PMS_WHATSAPP_PROVIDER=simulated` logs the
message. To send for real, add a class with `async send(to, text, files)` to `PROVIDERS` in
`agent/pms_agent/messages.py` and set the variable to its name.

### Daily email

With Resend set up in the Admin page ([Notification settings](#notification-settings)) or an SMTP
server in `.env` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`,
`SMTP_SECURITY`), signed-in users can turn on "Daily email" in the account menu. Every
morning at `PMS_DIGEST_TIME` (default 07:00, in `PMS_TIMEZONE`) each of them gets their hotel's key
figures, alerts (occupancy 5 points or more below last year, ADR 5% or revenue 10% below) and the
day's recommendations, with a button back to the site (`WEB_PUBLIC_URL`). "Send me one now" in the
same menu sends it right away, to check the settings. Each user gets it at most once a day, also
across restarts.

### Languages

The site is available in English and Latin American Spanish (es-419). The language follows the
browser (`Accept-Language`) until someone picks one with the EN/ES switcher in the header, which is
remembered in the `pms_lang` cookie. In Spanish:

- **Interface:** every label, message, sign-in page and error is translated.
- **Answers:** the agent answers in neutral Latin American Spanish ("tú", no "vosotros"), with
  commas for thousands and a period for decimals.
- **Charts and documents:** the agent passes `language="es"` to the chart and document tools.
  They then write dates (`T3 2026`, `octubre de 2026`), column headers (`Ingresos por
  habitaciones`), the source line and the About sheet (`Acerca de`) in Spanish; Claude writes the
  titles and commentary.
- **Your own language:** if someone writes in another language, the agent answers in that language.

Website text lives in `web/lib/i18n.ts`. The agent's language instructions and messages are in
`agent/pms_agent/prompts.py`, and the document labels are in `mcp_server/pms_mcp/i18n.py`.

### Share it with a Cloudflare Tunnel

`cloudflared` runs as a Docker service and connects out to Cloudflare, so nothing is opened on your
router or firewall. Your computer has to stay on while you share.

**Quick tunnel (free, no Cloudflare account or domain).** You get a random
`https://….trycloudflare.com` address, a new one each time it starts. With user accounts on
(`WEB_AUTH=password`, see "User accounts"), visitors sign in with their accounts and no other
password is needed. Otherwise protect it with a site-wide password (`WEB_PASSWORD`, which the
browser asks for):

```bash
scripts/share_cloudflare.sh                                            # with user accounts
scripts/share_cloudflare.sh --password admin:a-long-unique-password   # saves WEB_PASSWORD in .env
scripts/share_cloudflare.sh --stop
```

On Windows, add `WEB_PASSWORD=admin:a-long-unique-password` and `WEB_TRUST_PROXY=true` to `.env`, then:

```powershell
docker compose up -d
docker compose --profile quicktunnel up -d --force-recreate quicktunnel
docker compose --profile quicktunnel logs quicktunnel | Select-String trycloudflare.com
docker compose --profile quicktunnel stop quicktunnel                   # stop sharing
```

**Named tunnel (fixed address on a domain you have added to Cloudflare).**

1. In the Cloudflare dashboard, go to **Zero Trust → Networks → Tunnels** and create a tunnel
   (Cloudflared type).
2. Copy its token into `.env` as `CLOUDFLARE_TUNNEL_TOKEN`.
3. Under **Public hostnames**, add for example `reports.yourdomain.com` → service `http://web:5050`.
4. Protect it with a free **Zero Trust → Access** application that allows your team's emails (up to 50
   users), or with user accounts (`WEB_AUTH=password`), `WEB_AUTH=oidc` or `WEB_PASSWORD`. A fixed hostname also makes `WEB_AUTH=oidc` usable:
   set `WEB_PUBLIC_URL` to it.

```bash
scripts/share_cloudflare.sh --named            # add --access when an Access policy protects it
```

Without the script: `docker compose --profile tunnel up -d tunnel`.

`WEB_PASSWORD` (`user:password`, password of 12+ characters) works for any way of sharing the
site; with user accounts on it is an extra password in front of the sign-in page, so leave it
empty unless you want both. Leave out `$ ' " \ #` and spaces, which `.env` treats specially. Behind a tunnel, set
`WEB_TRUST_PROXY=true` (the script does) so the message limit counts each visitor.

### Run it on an Ubuntu server

`scripts/deploy_ubuntu.sh` sets up a copy on a fresh Ubuntu 22.04 or 24.04 server (2 vCPUs, 4 GB
RAM and 25 GB disk are enough) behind a Cloudflare named tunnel, so the server opens no ports
except SSH. On the server, as a user with sudo:

```bash
curl -fsSLO https://raw.githubusercontent.com/remcaro-rgb/pmsmcprpts/main/scripts/deploy_ubuntu.sh  # or scp it
bash deploy_ubuntu.sh --hostname reports.yourdomain.com
```

It installs Docker and the firewall (SSH only), clones the repository into `/opt/pmsmcprpts`,
writes `.env` with new database passwords and secrets, asks for the Anthropic API key and the
tunnel token (hidden), loads the sample data, starts everything with automatic restarts, connects
the tunnel and creates the first administrator (user accounts, `WEB_AUTH=password`). For a private
repository pass `--repo git@github.com:remcaro-rgb/pmsmcprpts.git`: the script creates a read-only
deploy key and shows where to add it. Run it again to update to the latest `main`; it keeps `.env`
and the data. Create the tunnel and its public hostname (`http://web:5050`) as in "Named tunnel"
above.

To clone a running installation (all data, accounts, conversations and settings) to a server in
one go, give Claude Code on that computer the prompt in [docs/clone-to-server-prompt.md](docs/clone-to-server-prompt.md).

To copy the FNSrooms data already imported elsewhere (e.g. a year of history on your computer)
instead of downloading it from the FNS API again, export it there and import it on the server:

```bash
scripts/fns_transfer.sh export                      # on your computer: fns-export-<date>.tar.gz
scp fns-export-*.tar.gz you@server:/opt/pmsmcprpts/
cd /opt/pmsmcprpts && scripts/fns_transfer.sh import fns-export-<date>.tar.gz   # on the server
```

The import matches each FNS hotel by its alojamiento ID (creating it if needed), replaces that
hotel's FNS rows in one transaction, checks the row counts, and keeps the sync history so the daily
import continues from there. Then copy the `FNS_*` settings into the server's `.env` and run the
deploy script again (it starts the daily import), and give people the hotel under Admin.

### Share it with ngrok

To open your local copy from other devices, publish it on your free ngrok domain, behind a sign-in:

1. Sign up at [ngrok.com](https://ngrok.com), install ngrok, and run `ngrok config add-authtoken <token>`.
2. Copy your free domain from dashboard.ngrok.com → **Domains** (for example `something.ngrok-free.app`).
3. With the stack running, from the repository folder:

```bash
scripts/share_ngrok.sh --domain something.ngrok-free.app --google you@gmail.com        # Google sign-in
scripts/share_ngrok.sh --domain something.ngrok-free.app --password admin:a-long-password
```

On Windows: `.\scripts\share_ngrok.ps1 -Domain something.ngrok-free.app -Google you@gmail.com`.

The script refuses to share without a sign-in, because anyone with the link could spend your Claude
credits. Use `--google` with emails (comma-separated), `--google-domain yourcompany.com`, or
`--password`. It checks the site is up and sets `WEB_TRUST_PROXY=true` so rate limits count each
visitor. Press Ctrl+C to stop sharing.

### Sign-in

Set `WEB_AUTH=oidc` to require sign-in. The website signs people in with OpenID Connect (Google,
Microsoft Entra ID, Okta, Auth0, Keycloak…) and lets in only the accounts on the same allowlist as
the MCP connector (`PMS_ALLOWED_EMAILS` / `PMS_ALLOWED_DOMAINS`). It needs:

| Variable | |
|---|---|
| `WEB_PUBLIC_URL` | Where people open the site, e.g. `http://localhost:5050`. Register `${WEB_PUBLIC_URL}/auth/callback` as a redirect URI at the provider. |
| `WEB_SESSION_SECRET` | 32+ characters (`openssl rand -hex 32`); encrypts the session cookie. |
| `PMS_OIDC_ISSUER`, `PMS_OIDC_CLIENT_ID`, `PMS_OIDC_CLIENT_SECRET` | The provider app, shared with the MCP server. Set `WEB_OIDC_CLIENT_ID` / `WEB_OIDC_CLIENT_SECRET` to use a separate app for the website. |

Sessions are an encrypted, HTTP-only cookie that lasts 12 hours; the allowlist is re-checked on
every request, so removing someone takes effect at once. With sign-in on, the chat rate limit
counts per user, each conversation belongs to the person who started it, and the agent tells the
MCP server who is asking (the service token followed by the user's email), so stored query results
are kept per person. The agent trusts the user the website sends it, so keep the agent port private
(compose binds it to 127.0.0.1).

### User accounts

Administrators create the people who may use the site, and choose which hotels each one sees. The
assistant never returns data from other hotels: the MCP server passes the signed-in user to
PostgreSQL with every query, and `pms.allowed_hotel_ids()` (`db/init/05_users.sh`) looks up that
user's hotels in the directory for the row-level security policies. Administrators see all hotels.
The model's queries run as `pms_readonly`, which can't read the accounts (schema `app`) or change
who it is acting for.

Each account has a name, email, phone, notes, unique ID (optional, your organisation's ID; it can be
used to sign in instead of the email) and password (10+ characters, chosen by its owner and stored as
a scrypt hash), plus whether it is an administrator and active. Hotels have an Alojamiento ID and a PMS ID, also edited
in the Admin page.

1. In `.env` (each secret from `openssl rand -hex 32`):

   ```bash
   WEB_AUTH=password
   WEB_SESSION_SECRET=<secret>
   PMS_MCP_SERVICE_TOKEN=<another secret>
   PMS_USER_DIRECTORY=true
   PMS_APP_DATABASE_URL=postgresql://pms_app:<PMS_APP_PASSWORD>@db:5432/pms
   ```

2. `docker compose up -d --build`. A database created before accounts existed, or before temporary
   passwords and 2FA, needs the script once (it adds the tables, the hotel IDs and the `pms_app` login,
   and is safe to re-run; `scripts/deploy_ubuntu.sh` does it). Until then people sign in as before, and
   the Admin page asks for it when a user is created:

   ```bash
   docker compose exec -T db bash < db/init/05_users.sh
   ```

   It sets the `pms_app` password from `PMS_APP_PASSWORD` in `.env` (default `pms_app`), which must
   match the one in `PMS_APP_DATABASE_URL`.

3. Create the first administrator (asks for the password; run again to reset it):

   ```bash
   docker compose exec agent python -m pms_agent.admin create-admin --email you@example.com --name "Your Name"
   docker compose exec agent python -m pms_agent.admin list
   docker compose exec agent python -m pms_agent.admin disable-2fa --email you@example.com   # phone and codes lost
   ```

4. Sign in at http://localhost:5050 and open **Admin** in the header to add users, tick their
   hotels, deactivate or delete them, and set the hotels' IDs. The list of hotels has a filter, and a
   first box that ticks or unticks all of them, or only the ones the filter finds.

**Passwords and 2FA** (with `WEB_AUTH=password`). The emails need [Notification
settings](#notification-settings) or SMTP, and `WEB_PUBLIC_URL`, where their buttons go:

- **A new user** gets a welcome email with a temporary password (random, good for 7 days). Signing in
  with it asks for one of their own first. Nobody types a password in the Admin page. If the email can't
  be sent, the administrator sees the temporary password once, to hand it over.
- **"Forgot your password?"** emails a link that works once, for one hour. The page says the same
  whether the account exists or not, and an account gets at most 3 links an hour.
- **Account security**, in the account menu, changes the password and turns two-step verification (2FA)
  on and off: the 6-digit codes (TOTP) of Google Authenticator, Microsoft Authenticator, 1Password and
  others. Turning it on gives 10 recovery codes, each good for one sign-in, which can also turn 2FA off
  when the phone is lost. It needs `FNS_SECRET_KEY`, which encrypts the app's key; if that changes, only
  recovery codes work.
- **Administrators** can reset a user's password (a new temporary one, by email) and turn off their 2FA,
  under **Edit**. Not their own: that takes their password and codes, or the commands above.
- Every change to a password or to 2FA is emailed to the account's owner. A new password ends the
  account's other sessions at once.

The code is in `agent/pms_agent/security.py` (temporary passwords, links, 2FA), `accounts.py` (what is
done and who is told), `account_mails.py` (the emails) and `web/lib/sign-in.ts` (the steps of the
sign-in).

Sign-in failures are limited (10 per login and 20 per browser address per 15 minutes, and 5 codes per
account). Admin
rights and the active flag are checked against the database on every request, so changes apply at
once, even to people already signed in. Administrators can't remove their own admin access or
delete themselves, and there is always at least one active administrator. Accounts also work with
`WEB_AUTH=oidc` (Google sign-in): the email decides the account, so no password is needed. Reseeding with `db/seed.py --reset` removes every user's hotel
assignments (the hotels are recreated), but keeps the accounts. For
Claude Desktop on the same machine (stdio), `PMS_LOCAL_USER=you@example.com` makes the MCP server
act as that account.

### Sign-in for the mobile app

With `WEB_AUTH=password`, the app signs in with the same accounts, through the website:

| Endpoint | |
|---|---|
| `GET /api/app-config` | Public: `{min_version, sign_in: "password" \| "oidc" \| "none", uploads: {max_bytes, max_files, extensions}}` |
| `POST /auth/device` | `{login, password, device}` gives `{access_token, expires_in, refresh_token}`; `device` is the phone's name. With 2FA on, or a temporary password, it gives `{next: "code" \| "password", step, email}` instead |
| `POST /auth/device/code` | `{step, code, lost}`: the second step with 2FA; `lost: "yes"` with a recovery code turns 2FA off |
| `POST /auth/device/password` | `{step, password}`: a password of their own in place of the temporary one |
| `POST /auth/device/renew` | `{refresh_token}` gives new ones of both; 401 when the phone has to sign in again |
| `POST /auth/device/sign-out` | `{refresh_token}` cancels that phone's sign-in |
| `GET /api/me` | `{email, name, is_admin}` of who is signed in |

Each step answers like the first one: with the tokens, or with what is still missing. A `step` lasts 10
minutes; 410 means starting again. The app sends the access token as `Authorization: Bearer` to the same
`/api` routes the website uses. It lasts 15 minutes. The renewal token works once, and also while its
replacement hasn't been used, in case the reply got lost; an older copy cancels the sign-in. A sign-in also
ends after 60 days without use, with a new password, and when the account is deactivated or deleted. The
agent keeps only hashes of these tokens, next to the conversations (`agent/pms_agent/devices.py`). A server
with `WEB_PASSWORD` can't be used from the app, because both need the `Authorization` header.

### iOS and Android app

`mobile/` is the app for phones: the same sign-in, key figures, recommendations, chat, files, saved reports
and scheduled tasks as the website, in English and Spanish. Administration, and turning 2FA on or off, stay
on the website. It's one React Native project ([Expo](https://docs.expo.dev)) for both systems, and it
imports `web/lib` directly (`@web/…`), so the chat's logic, texts and number formats are the same code:
changing them there changes both.

To try it on a Mac, install Xcode (iPhone simulator) or Android Studio (emulator), then:

```bash
cd mobile
npm ci
GOLIATT_SERVER_URL=http://localhost:3000 npx expo run:ios       # your own website, with WEB_AUTH=password
npx expo run:android                                            # without the variable: the demo server
adb reverse tcp:3000 tcp:3000                                   # lets the emulator reach this machine's localhost
```

`mobile/e2e/servers.sh` starts every server with test data on port 3102, for trying the app without a
Claude API key. An answer goes on when the phone sleeps or loses its connection, and the app picks it up
again on coming back. The phone keeps the renewal token in its secure storage (Keychain or Keystore) and
the last key figures seen; signing out erases both. App Store and Google Play aren't set up yet.

### AI model

**Admin → AI model** sets what the assistant answers with, for everyone: the Anthropic API key, the
model (Opus 5.6, Fable 5.2, Sonnet 5.6 or Haiku 5.5) and the effort (`low`, `medium`, `high`, `xhigh` or
`max`, [Anthropic's names](https://platform.claude.com/docs/en/build-with-claude/effort#effort-levels)).
Until something is changed there it uses the server's `.env` (`ANTHROPIC_API_KEY`, `PMS_CLAUDE_MODEL`, `PMS_CLAUDE_EFFORT`),
whose model is listed too, marked as the default; picking the default again goes back to following the
`.env`. Changes apply from the next question on, without a restart, also to open conversations, the
daily recommendations and the scheduled reports.

- A new key or model is tried with one tiny question before it is saved. If Anthropic refuses it (wrong
  key, no access to the model, no credit), nothing changes and the reason is shown. Opus 5.6 and
  Fable 5.2 need an Anthropic account that keeps data for 30 days, so one with zero data retention can't
  use them.
- The key is stored encrypted with `FNS_SECRET_KEY` (32+ characters; `scripts/deploy_ubuntu.sh` sets it)
  in the agent's database. Changing `FNS_SECRET_KEY` means entering the key again; meanwhile the `.env`'s
  is used.
- The key is shown masked. The eye icon shows it in full, to administrators only, and each time is
  written to the agent's log with who asked (as are changes, without the key).
- The list of models is `MODELS` in `agent/pms_agent/ai_settings.py`.
- **Test** sends Claude a short question with what is selected on the page, saved or not, and shows the
  model and effort used, the reply, the time, the tokens and the cost. The model is the one Anthropic's
  answer names. The answer doesn't say the effort, so that is the one sent (Anthropic refuses a level
  the model doesn't have).

#### API call log

Below the settings, **API call log** lists every question sent to Claude: from the chat, the scheduled
tasks, the daily recommendations, the email designs, the tests and the check made when settings are
saved. Its columns (user, hotel, request, failed, reply, model and effort, date and time of the request
and of the answer, duration, tokens and estimated cost) can all be sorted and filtered, from their
headers or together under **Filters**, and a line opens to the whole question and answer.

- A line is one question. Answering it can take several requests to Anthropic, one per round of tools:
  their tokens and cost are added up, and the open line says how many there were.
- **Failed** is a question without a complete answer: Anthropic returned an error, Claude declined, or
  the user stopped it. The reply column then says why.
- The cost is an estimate from [Anthropic's list prices](https://platform.claude.com/docs/en/about-claude/pricing#model-pricing),
  copied in `PRICES` in `agent/pms_agent/api_log.py`; update it when they change. A line keeps the cost
  it had when it was made.
- Administrators can read everyone's questions and answers there, and a line stays when the user deletes
  the conversation. Lines are deleted after a year (`PMS_API_LOG_DAYS`), checked every day and before the log
  is read.
- It needs user accounts, and has only the calls made since it was installed.

### Notification settings

**Admin → Notification settings** ("Configuración de Notificaciones") sets how the emails are sent
and how they look: the daily email, the scheduled tasks and those about accounts (welcome, password,
2FA), from the next one on, without a restart.

**Sending.** Paste an API key from [resend.com/api-keys](https://resend.com/api-keys) and enter the
sender's name and address, whose domain must be verified at
[resend.com/domains](https://resend.com/domains). From then on emails go out through Resend; without
a key, through the `.env`'s SMTP server, if there is one.

- The key is tried with Resend before it is saved, and a wrong one changes nothing. A key that can
  only send works too, but then the page can't tell whether the domain is verified.
- It is stored encrypted with `FNS_SECRET_KEY`, like the Anthropic key, and never shown again.
- **Send test** sends an example email, with the template as it is on the page, to any address.
- Each email is tried up to three times; the retries can't send it twice (they carry the same
  idempotency key).

**Template.** One design for every email, with a live preview of each of the nine kinds on a computer
and a phone. It is a list of blocks (logo, title, texts, content, button, lines, footer) with their
alignment, size and background, plus the colors, font and corners. The Goliatt logo, the content and
why the email was sent can't be taken out. Text colors are worked out from each background so they
can be read, and the logo turns white on dark ones. Emails about accounts keep their own button ("Sign
in", "Choose a new password") and always have its address in the text.

**Design with AI** changes the template as asked ("a dark blue header with the logo in the center"),
with the key and model of the chat. Claude hands back a design, never HTML, and nothing is saved until
**Save template**.

The code is in `agent/pms_agent/mailer.py` (sending), `mail_design.py` (the template), `mail_ai.py`
and `mail_samples.py` (the example emails). `mail_logos/` has PNG copies of `web/components/Logo.tsx`,
since Gmail doesn't show SVG; they travel inside each email.

### Develop

Develop locally (with the agent running on port 7001):

```bash
cd web && npm install
AGENT_URL=http://localhost:7001 npm run dev
```

To try the UI without an Anthropic API key, run the stand-in agent instead of the real one. It is
the real agent service and MCP server with a scripted stand-in for Claude that runs real queries
and answers from their results:

```bash
PMS_DATABASE_URL=postgresql://pms_readonly:pms_readonly@localhost:5432/pms \
  python web/e2e/fake_agent.py --port 7001
```

## Tests

```bash
pip install -r db/requirements-dev.txt -r mcp_server/requirements-dev.txt -r agent/requirements-dev.txt \
  -r fns_sync/requirements-dev.txt
PMS_TEST_ADMIN_URL=postgresql://pms:pms@localhost:5432/postgres \
PMS_TEST_DATABASE_URL=postgresql://pms_readonly:pms_readonly@localhost:5432/pms \
PMS_TEST_APP_DATABASE_URL=postgresql://pms_app:pms_app@localhost:5432/pms \
pytest
```

- `db/tests` create a throwaway database, seed a small window and check invariants (no
  double-booked rooms, statuses consistent with the business date, closed folios fully paid, KPI sanity).
- `mcp_server/tests` unit-test the SQL guard and formats, and call every tool through an
  in-process MCP client against the seeded database, opening the generated xlsx/pptx/docx/pdf
  to check their contents.
- `agent/tests` drive the tool loop and the SSE endpoint with a scripted fake Claude client
  (no API key needed) against real in-process MCP servers.
- `fns_sync/tests` run a full FNS import against a stand-in for the API built from its OpenAPI
  spec (`fns_sync/tests/fake_fns.py`) and check what is stored, per-hotel access and that the
  assistant's tools see the hotel.

Website:

```bash
cd web
npm test                      # unit tests: SSE parser, stream-event reducer, chart payloads, interface components, sign-in helpers
npm run build
PMS_DATABASE_URL=postgresql://pms_readonly:pms_readonly@localhost:5432/pms npm run e2e
```

The browser tests start a second copy of the site with sign-in on, against a test identity
provider (`web/e2e/fake_oidc.py`) that signs in as whatever email is typed. With
`PMS_TEST_APP_DATABASE_URL` set, a third copy runs with user accounts: an administrator creates a
user for one hotel, and that user's answers include only that hotel. That copy sends its email to a
test mail server (`web/e2e/fake_smtp.py`), which is how the scheduled task test gets its attachment,
or to a stand-in for Resend once an administrator sets it up.

The browser tests start the stand-in agent and the production build, then check a starter
question end to end (tool card, SQL, result table, Markdown answer), follow-up questions in one
conversation, Stop, reloading during an answer, refusals, interactive charts (tooltips, bars with a trend line and a second
axis, data table, PNG download) and downloading a generated .xlsx, .pptx and .pdf. The stand-in
understands "trend", "chart", "excel", "deck", "report", "slow", "every day" and "every Sunday" in a question, and
draws interfaces for "dashboard", "compare dates" and "tabs" (and a faulty one first for "broken"). If Playwright's own Chromium isn't installed, set
`PW_CHROMIUM_PATH` to a Chromium binary.

App:

```bash
cd mobile
npm run typecheck && npm test
```

`.github/workflows/mobile.yml` runs those on every pull request that touches the app. Started by hand
(**Actions → Mobile app → Run workflow**, choosing the branch), it also builds the app and walks through
it on an iPhone simulator and an Android emulator with [Maestro](https://maestro.dev)
(`mobile/e2e/walk.sh`), also in large text and with no connection. The run's artifacts have a picture
of each screen and the built app.

### Live check against the Claude API

With the stack running and `ANTHROPIC_API_KEY` set, `scripts/live_check.py` asks seven questions
in English and Spanish (last quarter's KPIs and a follow-up in the same conversation, channel
cancellation rates, a monthly occupancy chart, a KPI spreadsheet, a Q3 deck and a PDF report). It
saves each answer, its tool calls and the generated files, and writes `summary.md` with each
question's token usage and cost. It needs only the Python standard library:

```bash
python scripts/live_check.py                                 # the agent's model
PMS_CLAUDE_MODEL=claude-sonnet-5-5 docker compose up -d agent  # then run it again to compare
```

Or let `scripts/run_live_check.sh <model>` do it: it restarts the stack on that model, runs the
check, zips the results to `live-check-<model>.zip` and switches the agent back:

```bash
scripts/run_live_check.sh claude-haiku-5-5
```

Measured on the sample data (14 questions; costs at list prices):

| Model | Total | Simple question | Chart / spreadsheet | Deck / report |
|---|---|---|---|---|
| `claude-opus-5-5` | $1.57 | $0.02–0.10, 7–17 s | $0.07–0.15, 11–33 s | $0.16–0.22, 34–52 s |
| `claude-sonnet-5-5` (default) | $0.65–0.66 | $0.02–0.04, 6–11 s | $0.05, 8–12 s | $0.05–0.09, 13–27 s |

Both answered every question with correct tables. Opus wrote more analysis (year-on-year
comparisons and channel mix in decks without being asked); Sonnet's answers were shorter and,
in two runs, had no slips in their commentary.
