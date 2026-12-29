#!/usr/bin/env bash
# Move an existing DEVELOPMENT database from the superuser role to the application role `ceviora_app`.
# Dev only: it reads and rewrites the repository's .env (DATABASE_URL, CEVIORA_APP_DB_PASSWORD, POSTGRES_PASSWORD).
# The production-like and pilot stacks take their credentials from compose variables and have no data to move.
#
#   bash scripts/dev-db-migrate-role.sh                # dry-run (default): reports the state, the plan and any refusal
#   bash scripts/dev-db-migrate-role.sh --apply        # takes a pg_dump first, then applies, then verifies
#
# Before --apply (the database must be idle; the ownership change takes locks):
#   systemctl --user stop ceviora-dev ceviora-worker-dev
# After --apply:
#   docker compose -f docker-compose.dev.yml up -d --no-deps postgres     # picks up the new variables
#                                                                          (the compose file also needs REDIS_PASSWORD in .env: ./start-dev.sh adds one)
#   systemctl --user start ceviora-dev ceviora-worker-dev
#
# What --apply does (idempotent: a second run changes nothing but re-asserts the role and its password):
#   1. pg_dump -Fc of the database (checked with pg_restore -l) into --dump-dir, before anything is changed.
#   2. As the administration role (the bootstrap superuser, over the container's local socket, with search_path fixed to
#      pg_catalog: the app role owns `public` and could plant operators or views there that a superuser would run):
#      the role `ceviora_app` (NOSUPERUSER ...), the database owner, and the owner of every
#      table / sequence / type / function / schema in the database. The SQL of the first part is
#      config/postgres/init-db.sql, the file a new volume runs, so an old and a new environment end up with the same
#      role. One transaction, with lock_timeout 5s. If the env file has no POSTGRES_PASSWORD, a random one is set for the
#      administration role in the same transaction (the dev compose requires the variable).
#   3. The env file: the old file is kept as <env>.bak-before-app-role-<timestamp> (mode 600), then rewritten (mode 600,
#      atomically): DATABASE_URL uses ceviora_app, and CEVIORA_APP_DB_PASSWORD / POSTGRES_PASSWORD are added if missing.
#   4. Verification as ceviora_app over TCP (the path where scram is enforced, with the password of DATABASE_URL): not a
#      superuser, can create and drop a table, row counts as before (a difference is a warning: an owner change does not
#      change counts, so a difference means somebody wrote meanwhile).
#
# Refusals (also reported by the dry-run): DATABASE_URL does not point at this container's published port or at --db, its
# user is neither the administration role nor ceviora_app, its user is ceviora_app with a password that differs from
# CEVIORA_APP_DB_PASSWORD, the dev services are active (container ceviora-postgres only), or other sessions are connected
# to the database. --allow-live skips the last two.
#
# Passwords go to psql on stdin (or a 600 pgpass file inside the container) and are never printed or put in arguments.
# Rollback: restore the env file from the .bak file and restart (the superuser can use objects owned by ceviora_app).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INIT_SQL="$REPO_ROOT/config/postgres/init-db.sql"
APP_ROLE="ceviora_app"
PGPASS_IN_CONTAINER="/tmp/.dev-db-migrate-role.pgpass"
# shellcheck source=lib/dev-env-file.sh
source "$SCRIPT_DIR/lib/dev-env-file.sh"
# shellcheck source=lib/dev-db-checks.sh
source "$SCRIPT_DIR/lib/dev-db-checks.sh"

APPLY=false
ALLOW_LIVE=false
CONTAINER="ceviora-postgres"
DB="ceviora_dev"
ADMIN="ceviora"
ENV_FILE="$REPO_ROOT/.env"
DUMP_DIR="${HOME}/.local/state/ceviora/db-dumps"

usage() {
  sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Options:
  --apply              apply (default: dry-run)
  --allow-live         do not refuse because dev services are active or other sessions are connected
  --container NAME     PostgreSQL container (default ceviora-postgres)
  --db NAME            database (default ceviora_dev)
  --admin-user NAME    administration role (default ceviora)
  --env-file PATH      env file that holds DATABASE_URL (default <repo>/.env)
  --dump-dir DIR       where the pre-change dump goes (default ~/.local/state/ceviora/db-dumps)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=true ;;
    --allow-live) ALLOW_LIVE=true ;;
    --container) CONTAINER="${2:?--container needs a value}"; shift ;;
    --db) DB="${2:?--db needs a value}"; shift ;;
    --admin-user) ADMIN="${2:?--admin-user needs a value}"; shift ;;
    --env-file) ENV_FILE="${2:?--env-file needs a value}"; shift ;;
    --dump-dir) DUMP_DIR="${2:?--dump-dir needs a value}"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

log() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

TMP_FILES=()
cleanup() {
  local f
  for f in "${TMP_FILES[@]+"${TMP_FILES[@]}"}"; do rm -f "$f"; done
  docker exec "$CONTAINER" rm -f "$PGPASS_IN_CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Container, database and role names are interpolated into SQL / docker arguments: keep them plain.
for v in "$CONTAINER" "$DB" "$ADMIN"; do
  [[ "$v" =~ ^[A-Za-z0-9_.-]+$ ]] || die "unsafe name: $v"
done

command -v docker >/dev/null 2>&1 || die "docker is not installed"
[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" = "true" ] || die "container $CONTAINER is not running"
[ -f "$INIT_SQL" ] || die "missing $INIT_SQL"

# The administration session never resolves a name through `public` (owned by the app role): search_path is pg_catalog only.
admin_psql() { docker exec -i -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' "$CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$ADMIN" -d "$DB" "$@"; }
# As the app role over the local socket (no password), same fixed search_path.
app_psql_sock() { docker exec -i -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' "$CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$APP_ROLE" -d "$DB" "$@"; }
# As the app role over TCP (scram), with the password in a 600 pgpass file inside the container (set up by tcp_login_setup).
TCP_HOST=""
app_psql_tcp() { docker exec -i -e PGPASSFILE="$PGPASS_IN_CONTAINER" -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' "$CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -h "$TCP_HOST" -U "$APP_ROLE" -d "$DB" "$@"; }

docker exec "$CONTAINER" pg_isready -U "$ADMIN" -d "$DB" >/dev/null 2>&1 || die "PostgreSQL in $CONTAINER is not ready (db $DB, user $ADMIN)"

# Value of NAME in the env file (last assignment, surrounding quotes removed). Prints nothing if absent.
env_file_get() {
  local name="$1" line
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -E "^${name}=" "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  line="${line#"${name}="}"
  case "$line" in
    \"*\") line="${line#\"}"; line="${line%\"}" ;;
    \'*\') line="${line#\'}"; line="${line%\'}" ;;
  esac
  printf '%s' "$line"
}
env_file_has() { [ -f "$ENV_FILE" ] && grep -qE "^${1}=" "$ENV_FILE"; }

# Row counts of ordinary tables in public as "table=count" lines.
# A role that is not a superuser and owns `public` or a relation in it (the app role, or any other) can swap a table for a
# view between two statements or revoke its own SELECT. So the superuser counts only when `public` and every relation in
# it are owned by superusers (public_owned_by_superusers_only: pg_catalog only, in the same sense for every role name).
# Otherwise the counts are taken as the app role (local socket, or the given psql function), and fail (the caller reports
# "unknown") if the role is absent or cannot read.
row_counts() {
  local runner="${1:-}"
  if [ -z "$runner" ]; then
    if [ "$public_safe" = "t" ]; then runner=admin_psql
    elif [ "$public_safe" = "f" ] && [ -n "$role_row" ]; then runner=app_psql_sock
    else return 1; fi
  fi
  "$runner" -tA -c "
    select c.relname || '=' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') order by c.relname"
}

secret_ok() { [[ "$1" =~ ^[A-Za-z0-9_-]+$ ]]; }

# --- state (read-only) -------------------------------------------------------------------------------------------
role_row="$(admin_psql -tA -F ' ' -c "select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls from pg_roles where rolname = '$APP_ROLE'")"
db_owner="$(admin_psql -tA -c "select pg_get_userbyid(datdba) from pg_database where datname = current_database()")"
has_vector="$(admin_psql -tA -c "select count(*) from pg_extension where extname = 'vector'")"
public_safe="$(public_owned_by_superusers_only "$CONTAINER" "$DB" "$ADMIN")"
admin_is_super="$(admin_psql -tA -c "select rolsuper from pg_roles where rolname = current_user")"
[ "$admin_is_super" = "t" ] || die "$ADMIN is not a superuser; the administration role must be the bootstrap superuser"

owned_by_admin="$(admin_psql -tA -c "
  select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relowner = (select oid from pg_roles where rolname = current_user) and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
    and n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')")"
other_sessions="$(admin_psql -tA -c "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'")"
table_count="$(row_counts 2>/dev/null | wc -l || true)"; [ "$table_count" != "0" ] || table_count="0 or unknown (the app role cannot read them)"

problems=()

# DATABASE_URL: scheme://user:password@host:port/db[?query]
url_now="$(env_file_get DATABASE_URL)"
url_user=""; url_pw=""; url_host=""; url_port=""; url_db=""; url_query=""
URL_RE='^([a-z]+)://([^:/@]+):([^@]*)@([^:/?]+):([0-9]+)/([^?]*)(\?.*)?$'
if [ -z "$url_now" ]; then
  problems+=("DATABASE_URL is not set in $ENV_FILE")
elif [[ "$url_now" =~ $URL_RE ]]; then
  url_user="${BASH_REMATCH[2]}"; url_pw="${BASH_REMATCH[3]}"; url_host="${BASH_REMATCH[4]}"; url_port="${BASH_REMATCH[5]}"; url_db="${BASH_REMATCH[6]}"; url_query="${BASH_REMATCH[7]}"
  [ "$url_db" = "$DB" ] || problems+=("DATABASE_URL points at database '$url_db' but --db is '$DB'")
  if [ "$url_user" != "$ADMIN" ] && [ "$url_user" != "$APP_ROLE" ]; then
    problems+=("DATABASE_URL user is '$url_user'; expected $ADMIN or $APP_ROLE")
  fi
  # host:port must be what this container publishes (a URL for another database server must not be rewritten)
  url_ip="$url_host"; [ "$url_ip" = "localhost" ] && url_ip="127.0.0.1"
  published="$(docker port "$CONTAINER" 5432/tcp 2>/dev/null || true)"
  match=false
  while IFS= read -r pl; do
    [ -n "$pl" ] || continue
    pl_port="${pl##*:}"; pl_ip="${pl%:*}"; pl_ip="${pl_ip#[}"; pl_ip="${pl_ip%]}"
    if [ "$pl_port" = "$url_port" ] && { [ "$pl_ip" = "$url_ip" ] || [ "$pl_ip" = "0.0.0.0" ] || [ "$pl_ip" = "::" ]; }; then match=true; fi
  done <<<"$published"
  [ "$match" = true ] || problems+=("DATABASE_URL host:port ($url_host:$url_port) is not published by $CONTAINER (published: $(printf '%s' "$published" | tr '\n' ' '))")
else
  problems+=("DATABASE_URL is not of the form scheme://user:password@host:port/db")
fi

# Passwords
pw_source="none"
APP_PW="${CEVIORA_APP_DB_PASSWORD:-}"
if [ -n "$APP_PW" ]; then pw_source="environment"; else APP_PW="$(env_file_get CEVIORA_APP_DB_PASSWORD)"; [ -n "$APP_PW" ] && pw_source="env file"; fi
if [ -z "$APP_PW" ] && [ "$url_user" = "$APP_ROLE" ] && [ -n "$url_pw" ]; then APP_PW="$url_pw"; pw_source="DATABASE_URL"; fi
if [ -n "$APP_PW" ] && ! secret_ok "$APP_PW"; then
  problems+=("CEVIORA_APP_DB_PASSWORD must be URL-safe (letters, digits, _ and -; use hex): it goes into DATABASE_URL")
fi
if [ "$url_user" = "$APP_ROLE" ] && [ -n "$APP_PW" ] && [ "$url_pw" != "$APP_PW" ]; then
  problems+=("DATABASE_URL already uses $APP_ROLE with a password that differs from CEVIORA_APP_DB_PASSWORD; fix one of them (nothing is rewritten)")
fi
ADMIN_PW="${POSTGRES_PASSWORD:-}"
[ -n "$ADMIN_PW" ] || ADMIN_PW="$(env_file_get POSTGRES_PASSWORD)"
set_admin_pw=false
if ! env_file_has POSTGRES_PASSWORD; then set_admin_pw=true; fi
if [ -n "$ADMIN_PW" ] && ! secret_ok "$ADMIN_PW"; then
  problems+=("POSTGRES_PASSWORD must be letters, digits, _ and - (use hex)")
fi

# Live use
if [ "$ALLOW_LIVE" != true ]; then
  if [ "$CONTAINER" = "ceviora-postgres" ] && command -v systemctl >/dev/null 2>&1; then
    for unit in ceviora-dev ceviora-worker-dev; do
      if systemctl --user is-active --quiet "$unit" 2>/dev/null; then
        problems+=("systemd user service $unit is active: systemctl --user stop ceviora-dev ceviora-worker-dev first")
      fi
    done
  fi
  [ "$other_sessions" = "0" ] || problems+=("$other_sessions other session(s) are connected to $DB (stop the app and the worker, or pass --allow-live)")
fi

log "== state: container=$CONTAINER db=$DB admin=$ADMIN env-file=$ENV_FILE =="
log "role $APP_ROLE:            $([ -n "$role_row" ] && echo "exists (super createdb createrole replication bypassrls = $role_row)" || echo "absent")"
log "database owner:            $db_owner"
log "vector extension (unused): $([ "$has_vector" = "1" ] && echo present || echo absent); not created, not dropped"
log "relations owned by $ADMIN:  $owned_by_admin (tables, sequences, views; extension members excluded)"
log "DATABASE_URL user / db:    ${url_user:-<not found>} / ${url_db:-<not found>}"
log "app password source:       $pw_source$([ "$pw_source" = none ] && echo ' (--apply generates one)')"
log "admin password in env:     $(env_file_has POSTGRES_PASSWORD && echo present || echo 'absent (--apply generates one and sets it on the role)')"
log "public owned by superusers only: $public_safe (t: the superuser may count rows; f / unknown: only the app role does)"
log "other sessions on $DB:     $other_sessions"
log "tables in public:          $table_count"
log ""
log "== plan =="
log "1. pg_dump -Fc of $DB into $DUMP_DIR"
log "2. role $APP_ROLE, owner of the database and of every object ($ADMIN stays the administration role)"
if [ "$url_user" = "$APP_ROLE" ]; then
  log "3. DATABASE_URL already uses $APP_ROLE: unchanged (missing variables are added)"
else
  log "3. $ENV_FILE: DATABASE_URL switches to $APP_ROLE (backup of the file kept, mode 600)"
fi
log "4. verify as $APP_ROLE over TCP: not a superuser, create / drop a table works, row counts compared"

if [ "${#problems[@]}" -gt 0 ]; then
  log ""
  for pr in "${problems[@]}"; do printf 'REFUSED: %s\n' "$pr" >&2; done
  [ "$APPLY" = true ] && die "not applying" || die "the dry-run found the refusals above; --apply would stop"
fi

if [ "$APPLY" != true ]; then
  log ""
  log "dry-run: nothing was changed. Stop the dev services, then re-run with --apply."
  exit 0
fi

# --- apply -------------------------------------------------------------------------------------------------------
ts="$(date +%Y%m%d-%H%M%S)"
umask 077
mkdir -p "$DUMP_DIR"
dump_file="$DUMP_DIR/before-app-role-$ts.dump"

log ""
log "== 1/4 dump =="
docker exec "$CONTAINER" pg_dump -U "$ADMIN" -d "$DB" -Fc >"$dump_file" || { rm -f "$dump_file"; die "pg_dump failed"; }
[ -s "$dump_file" ] || die "dump is empty: $dump_file"
docker exec -i "$CONTAINER" pg_restore -l <"$dump_file" >/dev/null || die "pg_restore -l cannot read $dump_file"
log "dump: $dump_file ($(stat -c %s "$dump_file") bytes, readable by pg_restore -l)"

[ -n "$APP_PW" ] || APP_PW="$(random_hex 24)" || die "could not generate a password"
generated_admin=false
if [ "$set_admin_pw" = true ] && [ -z "$ADMIN_PW" ]; then ADMIN_PW="$(random_hex 24)" || die "could not generate a password"; generated_admin=true; fi

before_counts="$(row_counts 2>/dev/null)" || before_counts="unknown"

log ""
log "== 2/4 role, ownership =="
{
  printf 'SET LOCAL lock_timeout = %s;\n' "'5s'"
  printf '\\set ON_ERROR_STOP on\n'
  printf '\\set app_pw %s\n' "'$APP_PW'"
  if [ "$set_admin_pw" = true ]; then printf '\\set admin_pw %s\n' "'$ADMIN_PW'"; fi
  cat "$INIT_SQL"
  cat <<'SQL'

-- Ownership: only what the administration role owns and what is not part of an extension (the functions and types of an
-- old `vector` extension stay as they are). Sequences owned by a column follow their table.
DO $own$
DECLARE
  adm oid := (SELECT oid FROM pg_roles WHERE rolname = current_user);
  r record;
BEGIN
  FOR r IN
    SELECT n.nspname FROM pg_namespace n
    WHERE n.nspowner = adm AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO ceviora_app', r.nspname);
  END LOOP;

  FOR r IN
    SELECT c.oid::regclass AS rel, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = adm AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO ceviora_app',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, r.rel);
  END LOOP;

  FOR r IN
    SELECT c.oid::regclass AS rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = adm AND c.relkind = 'S'
      AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i', 'e'))
  LOOP
    EXECUTE format('ALTER SEQUENCE %s OWNER TO ceviora_app', r.rel);
  END LOOP;

  FOR r IN
    SELECT t.oid::regtype AS typ FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typowner = adm AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO ceviora_app', r.typ);
  END LOOP;

  FOR r IN
    SELECT p.oid::regprocedure AS fn, p.prokind FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proowner = adm AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO ceviora_app', CASE r.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, r.fn);
  END LOOP;
END
$own$;

\if :{?admin_pw}
  SELECT format('ALTER ROLE %I PASSWORD %L', current_user, :'admin_pw') \gexec
\endif
SQL
} | admin_psql --single-transaction >/dev/null
log "ok"

log ""
log "== 3/4 env file =="
env_changed=false
if [ "$url_user" != "$APP_ROLE" ] || ! env_file_has CEVIORA_APP_DB_PASSWORD || [ "$set_admin_pw" = true ]; then env_changed=true; fi
backup=""
if [ "$env_changed" = true ]; then
  backup="$ENV_FILE.bak-before-app-role-$ts"
  cp -p "$ENV_FILE" "$backup"
  chmod 600 "$backup"
  chmod 600 "$ENV_FILE"
  quote=""
  raw_line="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | tail -n 1)"
  case "${raw_line#DATABASE_URL=}" in \"*) quote='"' ;; \'*) quote="'" ;; esac
  new_line="DATABASE_URL=${quote}${url_now%%://*}://${APP_ROLE}:${APP_PW}@${url_host}:${url_port}/${url_db}${url_query}${quote}"
  tmp="$(mktemp "$ENV_FILE.tmp.XXXXXX")"
  TMP_FILES+=("$tmp")
  {
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        DATABASE_URL=*) printf '%s\n' "$new_line" ;;
        *) printf '%s\n' "$line" ;;
      esac
    done <"$ENV_FILE"
    env_file_has CEVIORA_APP_DB_PASSWORD || printf 'CEVIORA_APP_DB_PASSWORD=%s\n' "$APP_PW"
    [ "$set_admin_pw" != true ] || printf 'POSTGRES_PASSWORD=%s\n' "$ADMIN_PW"
  } >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE" || die "could not write $ENV_FILE (the role password was already set; run --apply again to set a new one)"
  log "$ENV_FILE rewritten (mode 600): DATABASE_URL uses $APP_ROLE$([ "$set_admin_pw" = true ] && echo ', POSTGRES_PASSWORD added')$(grep -q '^CEVIORA_APP_DB_PASSWORD=' "$backup" || echo ', CEVIORA_APP_DB_PASSWORD added')"
else
  log "$ENV_FILE already complete: unchanged"
fi
[ "$generated_admin" != true ] || log "a random POSTGRES_PASSWORD was set on role $ADMIN (value not shown; it is in $ENV_FILE)"

log ""
log "== 4/4 verify as $APP_ROLE =="
TCP_HOST="$(docker exec "$CONTAINER" hostname -i | awk '{print $1}')"
[ -n "$TCP_HOST" ] || die "cannot find the container's address"
printf '%s:5432:%s:%s:%s\n' "$TCP_HOST" "$DB" "$APP_ROLE" "$APP_PW" | docker exec -i "$CONTAINER" sh -c "umask 077; cat >$PGPASS_IN_CONTAINER"
app_flags="$(app_psql_tcp -tA -F ' ' -c "select current_user, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = current_user")" \
  || die "cannot log in as $APP_ROLE over TCP with the password of DATABASE_URL"
[ "$app_flags" = "$APP_ROLE f f f" ] || die "unexpected role flags: $app_flags"
app_psql_tcp -c "begin; create table public._role_check (id int); drop table public._role_check; commit;" >/dev/null || die "$APP_ROLE cannot create / drop a table"
after_counts="$(row_counts app_psql_tcp 2>/dev/null)" || after_counts="unknown"
left_over="$(admin_psql -tA -c "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relowner <> (select oid from pg_roles where rolname = '$APP_ROLE') and n.nspname = 'public' and c.relkind in ('r','p','v','m','S','f') and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')")"
[ "$left_over" = "0" ] || die "$left_over relations in public are still owned by another role"
log "login over TCP with the DATABASE_URL password: ok"
log "role flags: $app_flags (superuser f, createdb f, createrole f)"
log "create / drop table: ok"
if [ "$before_counts" = "unknown" ] || [ "$after_counts" = "unknown" ]; then
  log "row counts: not compared (before: $([ "$before_counts" = unknown ] && echo unavailable || echo taken), after: $([ "$after_counts" = unknown ] && echo unavailable || echo taken)); the app role could not read every table"
elif [ "$before_counts" = "$after_counts" ]; then
  log "row counts: $(printf '%s\n' "$after_counts" | wc -l) tables, identical before and after"
else
  log "WARNING: row counts differ before / after. An owner change does not change counts, so somebody wrote meanwhile; check that the app and the worker were stopped. The dump $dump_file is the state before the change."
fi
log "relations in public not owned by $APP_ROLE: 0"
log ""
log "Done. Next:"
log "  docker compose -f docker-compose.dev.yml up -d --no-deps postgres"
log "  systemctl --user start ceviora-dev ceviora-worker-dev"
log "When satisfied, remove what holds old credentials / data:"
[ -z "$backup" ] || log "  rm '$backup'"
log "  rm '$dump_file'   (keep it until the dev data has been checked; the plan is to delete before-app-role-*.dump on 2026-12-13)"
