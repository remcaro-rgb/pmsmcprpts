#!/usr/bin/env bash
# One curl test for every FNSrooms API method the daily importer (fns_sync) calls: the same address,
# body and dates as tonight's import. It only reads from FNS and saves nothing in the database.
#
#   scripts/fns_curl_tests.sh                    # every method once (14 calls)
#   scripts/fns_curl_tests.sh --all              # every call of a daily import (about 60)
#   scripts/fns_curl_tests.sh revenue pos        # only these methods
#   scripts/fns_curl_tests.sh --print            # write the curl commands, call nothing
#   scripts/fns_curl_tests.sh --date 2026-12-20  # as if the import ran that day
#   scripts/fns_curl_tests.sh --bodies answers   # also save FNS's full answers in this new folder
#
# Run it in the repository folder of the computer or server with the .env of the importer. It reads
# FNS_USER, FNS_PASSWORD, FNS_ALOJAMIENTO_ID, FNS_CENTRAL_ID, FNS_PMS_ID, FNS_MONEDA_ID, FNS_TIMEZONE
# and FNS_PAUSE from there. For another hotel (its ids are in Admin > FNS import), put them in front:
#   FNS_ALOJAMIENTO_ID=123 FNS_CENTRAL_ID=45 FNS_MONEDA_ID=3 scripts/fns_curl_tests.sh
#
# The results are also written to fns-curl-tests-<hotel id>-<time>.txt: each curl command, the HTTP
# status, the time and the structure of the answer (or the message FNS sent, without emails or phones).
# Neither the password nor guest data is in it, so it can be shared. The --bodies folder does have guest data: keep it private.
#
# Results: OK; NO DATA (FNS has nothing for those dates); NO RATE (no exchange rate for a day yet, the
# import asks again the next nights); TOO LONG (the import asks again in 30-day parts); DENIED, ERROR
# and TIMEOUT are failures. "optional" marks the calls the import can go on without. The exit code is
# 1 when a call that isn't optional failed.
set -euo pipefail
umask 077

die() { echo "error: $*" >&2; exit 2; }
METHODS="master payments invoices accounting_production revenue production_cc sales_reservations
         reservations availability blocks pos pos_tickets exchange production"

# --- the options ----------------------------------------------------------------------------------

ALL=0 PRINT=0 TODAY="" BODIES="" ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --all) ALL=1 ;;
    --print) PRINT=1 ;;
    --date) TODAY="${2:?--date needs a day, e.g. 2026-12-20}"; shift ;;
    --bodies) BODIES="${2:?--bodies needs a folder}"; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1 (see --help)" ;;
    *) case " $(echo $METHODS) " in *" $1 "*) ONLY="$ONLY $1 " ;; *) die "unknown method $1; choose from:" $METHODS ;; esac ;;
  esac
  shift
done

# --- the settings (the environment wins over .env, as in Docker Compose) ----------------------------

setting() {  # setting NAME [default]
  local v="${!1:-}"
  if [ -z "$v" ] && [ -f .env ]; then
    v="$(grep -E "^$1=" .env | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
    # Quoted or not, with or without a comment after it, as Docker Compose reads it.
    v="$(printf '%s\n' "$v" | sed -E \
      -e "s/^[[:space:]]*'([^']*)'[[:space:]]*(#.*)?\$/\\1/; t" \
      -e 's/^[[:space:]]*"(([^"\\]|\\.)*)"[[:space:]]*(#.*)?$/\1/; t unescape' \
      -e 's/(^|[[:space:]]+)#.*$//; s/^[[:space:]]+//; s/[[:space:]]+$//' -e b \
      -e ':unescape' -e 's/\\(["\\$])/\1/g')"
  fi
  printf '%s' "${v:-${2:-}}"
}
number() { [[ "$2" =~ ^[0-9]*$ ]] || die "$1 must be a whole number (it is '$2')"; }

FNS_USER="$(setting FNS_USER)"
FNS_PASSWORD="$(setting FNS_PASSWORD)"
BASE="$(setting FNS_BASE_URL https://ms.fnsmanager.com)"; BASE="${BASE%/}"
ALOJ="$(setting FNS_ALOJAMIENTO_ID)"; number FNS_ALOJAMIENTO_ID "$ALOJ"
CENTRAL="$(setting FNS_CENTRAL_ID)"; number FNS_CENTRAL_ID "$CENTRAL"; [ "$CENTRAL" != 0 ] || CENTRAL=""
PMS="$(setting FNS_PMS_ID)"; number FNS_PMS_ID "$PMS"
MONEDA="$(setting FNS_MONEDA_ID)"; number FNS_MONEDA_ID "$MONEDA"; [ "$MONEDA" != 0 ] || MONEDA=""
[ -n "$MONEDA" ] || [ "$(setting FNS_CURRENCY)" != USD ] || USD=2
ZONE="$(setting FNS_TIMEZONE Europe/Madrid)"
PAUSE="$(setting FNS_PAUSE 1)"
command -v python3 >/dev/null || die "python3 is needed to read the answers"
[ -n "$ALOJ" ] || die "set FNS_ALOJAMIENTO_ID (the hotel's id, in Admin > FNS import), in .env or in front of the command"
if [ "$PRINT" = 0 ]; then
  command -v curl >/dev/null || die "curl is needed"
  [ -n "$FNS_USER" ] && [ -n "$FNS_PASSWORD" ] || die "set FNS_USER and FNS_PASSWORD in .env (run this in the repository folder)"
fi

# --- the dates of a daily import --------------------------------------------------------------------

TODAY="${TODAY:-$(TZ="$ZONE" date +%F)}"
day() {  # day N: today plus N days (GNU date on Linux, BSD date on a Mac)
  date -u -d "$TODAY $1 day" +%F 2>/dev/null || date -u -j -v"$1"d -f %F "$TODAY" +%F
}
[[ "$TODAY" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && day +0 >/dev/null 2>&1 || die "--date must look like 2026-12-20 (it is '$TODAY')"
BACK=-7                 # what every night reads again
REVENUE_AHEAD=+365      # reservations on the books
SALES_AHEAD=+90
BLOCKS_AHEAD=+90
AVAILABILITY_AHEAD=+180

# --- one call ---------------------------------------------------------------------------------------

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
OUT="fns-curl-tests-$ALOJ-$(date +%Y%m%d-%H%M%S).txt"
if [ -n "$BODIES" ]; then mkdir "$BODIES" || die "--bodies needs a folder that doesn't exist yet"; fi
: > "$OUT"
say() { printf '%s\n' "$*" | tee -a "$OUT"; }

# Reads an answer as the importer does (fns_sync/client.py): its result, then the message FNS sent or
# the structure of the data (field names and counts, no values).
cat > "$WORK/read.py" <<'PY'
import json, re, sys

status, raw = int(sys.argv[1]), open(sys.argv[2], "rb").read().decode("utf-8", "replace")

def shape(v, depth=0):
    if isinstance(v, dict) and v:
        keys = list(v)
        named = all(re.fullmatch(r"[A-Za-z_@ ]{1,30}", str(k)) for k in keys[:20])
        listed = ", ".join(map(str, keys[:12])) + (", ..." if len(keys) > 12 else "") if named else f"{len(keys)} ids or dates"
        return f"{{{listed}}}" + (f" -> {shape(v[keys[0]], depth + 1)}" if depth < 3 else "")
    if isinstance(v, list):
        return f"[{len(v)} x {shape(v[0], depth + 1)}]" if v and depth < 3 else f"[{len(v)}]"
    return "{}" if v == {} else type(v).__name__

try:
    data = json.loads(raw)
except ValueError:
    data = None
message = next((str(data[k]) for k in ("mensaje", "error", "message") if data.get(k)), "") if isinstance(data, dict) else ""

def clean(text):  # the results are shared: no emails or phones (dates stay)
    text = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[REDACTED]", " ".join(text.split()))
    return re.sub(r"(?<![\d-])(?!\d{4}-\d\d-\d\d)\+?\d[\d\s().-]{7,18}\d(?!\d)", "[REDACTED]", text)[:300]

# What to show of an answer that isn't data: its message or, for an error page, its text. JSON without
# a message, or cut short, could have guests in it, whatever its status: only its structure is shown.
if data is not None:
    said = clean(message) if message and not re.search(r"[{\[]", message) else "no message: " + shape(data)
elif raw.lstrip()[:1] in ("{", "["):
    said = "incomplete JSON"
else:
    said = clean(raw) or "empty answer"

def is_(pattern):
    return re.search(pattern, message, re.I)

if status == 404 or status >= 400 and is_(r"no se (han )?encontrad|sin (datos|resultados)|no hay (datos|resultados|registros)"):
    print("NO DATA", said, sep="\t")
elif is_(r"no existe tipo de cambio"):
    print("NO RATE", said, sep="\t")
elif status >= 400 and is_(r"rango de fechas no puede|superior a \d+ d[ií]as|period not valid"):
    print("TOO LONG", said, sep="\t")
elif status in (401, 403):
    print("DENIED", said, sep="\t")
elif status >= 400:
    print("ERROR", said, sep="\t")
elif not raw.strip():
    print("NO DATA", "empty answer", sep="\t")
elif data is None:
    print("ERROR", "the answer is not JSON: " + said, sep="\t")
elif isinstance(data, dict) and data and set(data) <= {"error", "@attributes", "mensaje"}:
    print("ERROR", said, sep="\t")
else:
    print("OK", shape(data), sep="\t")
PY

# The currency of the accounting entries, for a hotel without FNS_MONEDA_ID (as the importer does).
cat > "$WORK/currency.py" <<'PY'
import collections, json, sys

try:
    moves = json.load(open(sys.argv[1], encoding="utf-8"))["movimientos"]
    moves = moves.values() if isinstance(moves, dict) else moves
    seen = collections.Counter(str(m["moneda_id"]) for m in moves if m.get("moneda_id") and m.get("currency"))
    print(next((k for k, _ in seen.most_common(1) if k.isdigit()), ""))
except (OSError, ValueError, KeyError, TypeError, AttributeError):
    print("")
PY

fns_login() {  # the account for curl -K, so the password never shows in the list of processes
  printf 'user = "%s"\n' "$(printf '%s' "$FNS_USER:$FNS_PASSWORD" | sed 's/\\/\\\\/g; s/"/\\"/g')"
}

# The optional fields of a body (in variables: the old bash of a Mac reads quotes in ${//} differently).
F_CENTRAL='"central_id":@CENTRAL,' F_BLANK='"central_id":"",' F_PMS=',"pms_id":@PMS'

N=0 FAILED=0 SUMMARY="" NO_BLANK_CENTRAL=0

wanted() { [ -z "$ONLY" ] || case "$ONLY" in *" $1 "*) true ;; *) false ;; esac; }

# fns METHOD LABEL PATH BODY [optional]. In the body, @ALOJ @CENTRAL @PMS and @MONEDA are the settings;
# a hotel without a central or PMS id leaves that field out, as the importer does.
fns() {
  local method="$1" label="$2" path="$3" body="$4" optional="${5:-}" code=000 seconds=0 bytes=0 result detail rc
  wanted "$method" || return 0
  if [ -z "$CENTRAL" ]; then body="${body//$F_CENTRAL/}"; fi
  if [ -z "$CENTRAL" ] || [ "$NO_BLANK_CENTRAL" = 1 ]; then body="${body//$F_BLANK/}"; fi
  if [ -z "$PMS" ]; then body="${body//$F_PMS/}"; fi
  body="${body//@ALOJ/$ALOJ}"; body="${body//@CENTRAL/$CENTRAL}"; body="${body//@PMS/$PMS}"
  body="${body//@MONEDA/${MONEDA:-1}}"

  N=$((N + 1))
  say ""
  say "### $N. $method: $label"
  say "curl -sS -X POST '$BASE$path' -u \"\$FNS_USER:\$FNS_PASSWORD\" -H 'Content-Type: application/json' -H 'Accept: application/json' -d '$body'"
  [ "$PRINT" = 0 ] || return 0

  rc=0
  : > "$WORK/answer"
  curl -sS -X POST "$BASE$path" -K <(fns_login) -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -d "$body" --connect-timeout 20 --max-time 300 -o "$WORK/answer" \
    -w '%{http_code} %{time_total} %{size_download}\n' > "$WORK/stats" 2> "$WORK/curl_error" || rc=$?
  read -r code seconds bytes < "$WORK/stats" || true
  if [ "$rc" != 0 ]; then
    result=ERROR; [ "$rc" != 28 ] || result=TIMEOUT
    detail="$(tr '\n' ' ' < "$WORK/curl_error")"
  else
    IFS=$'\t' read -r result detail < <(python3 "$WORK/read.py" "$code" "$WORK/answer") || true
    if [ -n "$BODIES" ]; then cp "$WORK/answer" "$BODIES/$(printf '%02d' "$N")-$method.json"; fi
  fi
  say "-> $result${optional:+ (optional)}  HTTP $code  ${seconds}s  $bytes bytes"
  say "   $detail"
  SUMMARY="$SUMMARY$(printf '%3d  %-9s %-9s %-4s %8ss  %-22s %s' "$N" "$result" "$optional" "$code" "$seconds" "$method" "$label")"$'\n'
  sleep "$PAUSE"

  case "$result" in
    DENIED)
      # Some accounts refuse central_id "" as wrong credentials: the importer then leaves it out.
      if [ "$NO_BLANK_CENTRAL" = 0 ] && [[ "$body" == *"$F_BLANK"* ]]; then
        NO_BLANK_CENTRAL=1
        fns "$method" "$label (again without central_id)" "$path" "${body//$F_BLANK/}" "$optional"
        return 0
      fi ;;
    ERROR|TIMEOUT) ;;
    *) return 0 ;;
  esac
  [ -n "$optional" ] || FAILED=$((FAILED + 1))
}

# parts METHOD LABEL PATH BODY FROM TO DAYS [optional]: the call for each part of at most DAYS days
# of the range (FNS searches 30 days at most); without --all, only the first part.
parts() {
  local from="$5" to="$6" last body
  while [ "$from" -le "$to" ]; do
    last=$((from + $7 - 1)); [ "$last" -le "$to" ] || last=$((to))
    body="${4//@FROM/$(day "$(printf '%+d' "$from")")}"; body="${body//@TO/$(day "$(printf '%+d' "$last")")}"
    fns "$1" "$2 $(day "$(printf '%+d' "$from")") to $(day "$(printf '%+d' "$last")")" "$3" "$body" "${8:-}"
    [ "$ALL" = 1 ] || break
    from=$((last + 1))
  done
}

say "FNS curl tests for hotel (alojamiento) $ALOJ, central ${CENTRAL:-none}, PMS ${PMS:-none}, import of $TODAY"
say "To run a command by hand, load the account first: set -a; source .env; set +a"

# --- 1. Master data: /v1/maestros/alojamiento.php (one call per list) ---------------------------------

LISTS="th"
if [ "$ALL" = 1 ]; then
  LISTS="th th_completo habitaciones cc ofertas canales subcanales segmentos agencias agentes empresas paises
         usuarios sucursales salones pv servicios usuariosGastro alojamientos clientes"
fi
for list in $LISTS; do
  fns master "list $list" /v1/maestros/alojamiento.php \
    '{"filter":{"central_id":"","alojamiento_id":@ALOJ,"listado":"'"$list"'","pms_id":@PMS}}' optional
done

# --- 2 to 4. Accounting: payments, invoices and production --------------------------------------------

ACCOUNTING='{"filter":{"alojamiento_id":@ALOJ,"start_date":"@FROM","end_date":"@TO","pms_id":@PMS}}'
parts payments "payments" /v1/contabilidad/cobros.php "$ACCOUNTING" $BACK 0 999
if [ -z "$MONEDA" ] && [ -s "$WORK/answer" ] && wanted payments; then MONEDA="$(python3 "$WORK/currency.py" "$WORK/answer")"; fi
parts invoices "invoices" /v1/contabilidad/facturacion.php "$ACCOUNTING" $BACK 0 999
parts accounting_production "accounting of the production" /v1/contabilidad/produccion.php "$ACCOUNTING" $BACK 0 999
if [ -z "$MONEDA" ] && [ -s "$WORK/answer" ] && wanted accounting_production; then MONEDA="$(python3 "$WORK/currency.py" "$WORK/answer")"; fi
if [ -n "$MONEDA" ]; then
  say ""; say "Amounts in the currency with FNS id $MONEDA."
else
  MONEDA="${USD:-1}"
  say ""; say "Amounts in the currency with FNS id $MONEDA (1 = EUR, 2 = USD): set FNS_MONEDA_ID if the hotel uses another one."
fi

# --- 5. Revenue report ---------------------------------------------------------------------------------

parts revenue "revenue report" /v1/ventas/revenue.php \
  '{"filter":{"alojamiento_id":@ALOJ,"central_id":"","start_date":"@FROM","end_date":"@TO","moneda_id":@MONEDA,"impuesto":0,"pms_id":@PMS}}' \
  $BACK $REVENUE_AHEAD 999

# --- 6. Production by cost centre ------------------------------------------------------------------------

parts production_cc "production by cost centre" /v1/ventas/produccion_cc.php \
  '{"filter":{"alojamiento_id":@ALOJ,"central_id":@CENTRAL,"start_date":"@FROM","end_date":"@TO","moneda_id":@MONEDA,"impuesto":0,"pms_id":@PMS}}' \
  $BACK 0 999

# --- 7. Production by reservation --------------------------------------------------------------------------

parts sales_reservations "production by reservation" /v1/custom/ventas1.php \
  '{"filter":{"alojamiento_id":@ALOJ,"start_date":"@FROM","end_date":"@TO","pms_id":@PMS}}' $BACK $SALES_AHEAD 999

# --- 8. Reservations (all; the cancelled and modified searches with --all) ----------------------------------

RESERVATIONS='{"filter":{"central_id":@CENTRAL,"alojamiento_id":@ALOJ,"start_date":"@FROM","end_date":"@TO","estado":"@STATE","verTitular":1,"verHuespedes":1,"verDetalles":1,"verInhouse":1,"pms_id":@PMS}}'
parts reservations "Todas" /v1/reservas/listado.php "${RESERVATIONS/@STATE/Todas}" $BACK 0 30
if [ "$ALL" = 1 ]; then
  parts reservations "canceladas" /v1/reservas/listado.php "${RESERVATIONS/@STATE/canceladas}" $BACK 0 30 optional
  parts reservations "modificadas" /v1/reservas/listado.php "${RESERVATIONS/@STATE/modificadas}" $BACK 0 30 optional
fi

# --- 9. Availability and rates --------------------------------------------------------------------------------

parts availability "availability and rates" /v1/disponibilidad/consulta.php \
  '{"filter":{"start_date":"@FROM","end_date":"@TO","central_id":@CENTRAL,"alojamiento_id":@ALOJ,"pms_id":@PMS}}' \
  0 $AVAILABILITY_AHEAD 30

# --- 10. Room blocks --------------------------------------------------------------------------------------------

parts blocks "room blocks" /v1/reservas/bloqueos.php \
  '{"filter":{"central_id":@CENTRAL,"alojamiento_id":@ALOJ,"start_date":"@FROM","end_date":"@TO","pms_id":@PMS}}' \
  $BACK $BLOCKS_AHEAD 30 optional

# --- 11. Point-of-sale products -----------------------------------------------------------------------------------

parts pos "products of each ticket" /v1/ventas/pos.php \
  '{"filter":{"central_id":@CENTRAL,"alojamiento_id":@ALOJ,"start_date":"@FROM","end_date":"@TO","tipo":1,"pms_id":@PMS}}' \
  $BACK 0 999

# --- 12. Point-of-sale tickets (the production report for Gastro; one call per day) --------------------------------

parts pos_tickets "Gastro tickets" /v1/ventas/produccion.php \
  '{"filter":{"alojamiento_id":@ALOJ,"central_id":@CENTRAL,"start_date":"@FROM","end_date":"@TO","moneda_id":@MONEDA,"impuesto":0,"fecha_simulacion":"'"$TODAY"'","fuente":"gastro","total":0,"pms_id":@PMS},"group":["dia","punto_de_venta_id","id","usuario_id","cc_id","subcc_id"]}' \
  $BACK 0 1

# --- 13. Exchange rates from the hotel's currency to EUR (1) and USD (2) --------------------------------------------

for target in 1 2; do
  [ "$target" != "$MONEDA" ] || continue
  parts exchange "currency $MONEDA to $target," /v1/maestros/cambio.php \
    '{"central_id":@CENTRAL,"start_date":"@FROM","end_date":"@TO","moneda_src_id":@MONEDA,"moneda_dst_id":'"$target"',"pms_id":@PMS}' \
    $BACK 0 30 optional
  [ "$ALL" = 1 ] || break
done

# --- 14. Production by channel and segment (one call per day) --------------------------------------------------------

parts production "production by channel" /v1/ventas/produccion.php \
  '{"filter":{"alojamiento_id":@ALOJ,"central_id":@CENTRAL,"start_date":"@FROM","end_date":"@TO","moneda_id":@MONEDA,"impuesto":0,"fecha_simulacion":"'"$TODAY"'","fuente":"","total":0,"pms_id":@PMS},"group":["canal_id","segmento_id"]}' \
  $BACK 0 1

# --- the results -----------------------------------------------------------------------------------------------------

say ""
if [ "$PRINT" = 1 ]; then
  say "$N commands, none run."
else
  say "### Summary"
  say "  #  result    optional  HTTP      time  method                 call"
  printf '%s' "$SUMMARY" | tee -a "$OUT"
  say ""
  if [ "$FAILED" = 0 ]; then say "$N calls, none failed."; else say "$N calls, $FAILED failed."; fi
fi
echo "Written to $OUT" >&2
[ "$FAILED" = 0 ]
