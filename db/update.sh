#!/bin/bash
# Brings an existing database up to date with this version of the code: the tables, columns and views
# of db/init, which the database's own image only applies when it is created. docker compose runs it
# (service db-update) each time the app starts; applying it again changes nothing.
# It never stops the app from starting: without the update, only what is new in it is missing.
here="$(dirname "$0")/init"
for _ in $(seq 60); do
  psql -Atqc "SELECT 1" >/dev/null 2>&1 && break  # a new database answers once db/init has finished
  sleep 1
done
# In this order: 07 redefines one of 06's views. All of it or nothing.
if psql -q -v ON_ERROR_STOP=1 --single-transaction -c "SET client_min_messages = warning" \
     -f "$here/06_fns.sql" -f "$here/07_security_and_perf.sql" >/dev/null; then
  echo "The database is up to date."
else
  echo "WARNING: the database could NOT be updated (see the error above). The app starts anyway, without what's new." >&2
fi
exit 0
