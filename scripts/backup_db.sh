#!/usr/bin/env bash
#
# Save a full copy of the live database on this computer, then prove that copy can be restored.
#
#   railway run --no-local --service hisahab-api --environment production -- bash scripts/backup_db.sh
#
# Railway hands over the connection; nothing is typed, printed or stored but the copy itself.
# It only READS the live database. Every figure it prints at the end comes from the restored copy.
#
# Not in the copy: receipt photographs (Supabase Storage) and sign-in passwords (Supabase Auth).
set -euo pipefail

: "${DATABASE_URL:?Run this through 'railway run' -- see the top of this file.}"
IMAGE="${PG_IMAGE:-postgres:17-alpine}" # pg_dump must be at least as new as the server
docker info >/dev/null 2>&1 || { echo "Docker is not running. Open Docker Desktop, wait a minute, and run this again."; exit 1; }

# The password contains '%', so the address is taken apart properly rather than with sed. The
# transaction pooler (6543) cannot be dumped from; the same host answers on 5432 in session mode.
eval "$(python3 - <<'PY'
import os, shlex
from urllib.parse import unquote, urlsplit
url = urlsplit(os.environ["DATABASE_URL"])
host = url.hostname or ""
if not host.endswith((".supabase.com", ".supabase.co")) and not os.environ.get("BACKUP_ANY_HOST"):
    print("echo 'This is not the live database. Nothing was copied.'; exit 1")  # run by the eval
    raise SystemExit
values = {
    "PGHOST": host, "PGPORT": "5432" if url.port == 6543 else str(url.port or 5432),
    "PGUSER": unquote(url.username or ""), "PGPASSWORD": unquote(url.password or ""),
    "PGDATABASE": url.path.lstrip("/"),
}
for name, value in values.items():
    print(f"export {name}={shlex.quote(value)}")
PY
)"

folder="${BACKUP_DIR:-$HOME/HiSahab-backups}"
file="hisahab-$(date +%Y-%m-%d-%H%M).dump"
mkdir -p "$folder" && chmod 700 "$folder"
checker="hisahab-backup-check-$$"
trap 'docker rm -f "$checker" >/dev/null 2>&1 || true; rm -f "$folder/$file.part"' EXIT

echo "1 of 2  Copying the live database..."
docker run --rm -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD -e PGDATABASE "$IMAGE" \
  pg_dump --schema=public --no-owner --no-privileges --format=custom > "$folder/$file.part"
chmod 600 "$folder/$file.part"

echo "2 of 2  Checking the copy by restoring it..."
docker run -d --name "$checker" -e POSTGRES_PASSWORD=check "$IMAGE" >/dev/null
# Over TCP on purpose: the image's first-run server answers on the socket only, then restarts.
for _ in $(seq 60); do docker exec "$checker" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 1; done
docker exec "$checker" psql -qU postgres -c "DROP SCHEMA public CASCADE" 2>/dev/null
docker exec -i "$checker" pg_restore --exit-on-error --no-owner --no-privileges -U postgres -d postgres < "$folder/$file.part"
facts="$(docker exec "$checker" psql -U postgres -tAF ' ' -v ON_ERROR_STOP=1 -c \
  "SELECT (SELECT count(*) FROM shifts), (SELECT max(business_date) FROM shifts), (SELECT count(*) FROM credit_sales), (SELECT count(*) FROM expenses), (SELECT version_num FROM alembic_version)")"
read -r shifts latest sales expenses version <<<"$facts"
[ "${shifts:-0}" -gt 0 ] || { echo "The copy has no shifts in it, so it was not kept."; exit 1; }

mv "$folder/$file.part" "$folder/$file"
echo
echo "BACKUP OK"
echo "  Days entered up to: $latest ($shifts shifts)"
echo "  Udhaar slips: $sales   Expenses: $expenses   Database version: $version"
echo "  Saved as: $folder/$file ($(du -h "$folder/$file" | cut -f1 | tr -d ' '))"
