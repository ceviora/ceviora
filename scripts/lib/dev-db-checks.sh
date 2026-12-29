# sourced only (no shebang, not executable): used by reset-dev.sh and scripts/dev-db-migrate-role.sh.
#
# public_owned_by_superusers_only <container> <db> <admin-user>
#   Prints "t" when the `public` schema and every relation in it (tables, views, sequences, indexes, ... of every relkind)
#   is owned by a superuser and nobody but a superuser (not PUBLIC either) holds CREATE on `public`; "f" when any of them
#   is owned by a role that is not a superuser or such a role can create objects there; and "unknown" when it cannot be told. Only pg_catalog is read (search_path is fixed to pg_catalog,pg_temp), so nothing in `public` is
#   resolved or run. The owner of `public` is the effective one: since PostgreSQL 15 a fresh `public` belongs to
#   pg_database_owner, which means the owner of the database.
#
#   A role that is not a superuser and owns `public` or something in it (the application role `ceviora_app` in dev, but
#   equally any other role) can plant an operator, a function or a view there, swap a table for a view between two
#   statements, or REVOKE its own SELECT. Only when this prints "t" is there no such boundary to protect, and a superuser
#   session may read the tables.
public_owned_by_superusers_only() {
    local container="$1" db="$2" admin="$3" out
    out="$(docker exec -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' "$container" psql -X -U "$admin" -d "$db" -tAc "
        select case when
            exists (select 1 from pg_catalog.pg_namespace n
                      join pg_catalog.pg_database d on d.datname = pg_catalog.current_database()
                      join pg_catalog.pg_roles r on r.oid = case when n.nspowner = 'pg_database_owner'::pg_catalog.regrole then d.datdba else n.nspowner end
                     where n.nspname = 'public' and r.rolsuper)
            and not exists (select 1 from pg_catalog.pg_namespace n, lateral pg_catalog.aclexplode(n.nspacl) a
                      left join pg_catalog.pg_roles r on r.oid = a.grantee
                     where n.nspname = 'public' and a.privilege_type = 'CREATE'
                       and a.grantee <> 'pg_database_owner'::pg_catalog.regrole and (a.grantee = 0 or not r.rolsuper))
            and not exists (select 1 from pg_catalog.pg_class c
                      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                      join pg_catalog.pg_roles r on r.oid = c.relowner
                     where n.nspname = 'public' and not r.rolsuper)
            then 't' else 'f' end" 2>/dev/null)" || { printf 'unknown'; return 0; }
    case "$out" in t | f) printf '%s' "$out" ;; *) printf 'unknown' ;; esac
}

# count_public_users <container> <db> <admin-user> [app-role]
#   Prints the number of rows of public.users, 0 if there is no such table yet, or "unknown" if it cannot be told.
#
#   The superuser session reads `public.users` only when public_owned_by_superusers_only says "t" (no role that is not a
#   superuser owns anything it could tamper with); its queries fix search_path to pg_catalog. Otherwise the count is
#   taken as the application role (when it exists), and when that fails, or the role does not exist, the answer is
#   "unknown" (fail closed: the caller skips what depends on it).
count_public_users() {
    local container="$1" db="$2" admin="$3" app_role="${4:-ceviora_app}" role_there n kind safe
    local pgopt='-c search_path=pg_catalog,pg_temp'
    safe="$(public_owned_by_superusers_only "$container" "$db" "$admin")"
    if [ "$safe" = "t" ]; then
        kind="$(docker exec -e PGOPTIONS="$pgopt" "$container" psql -X -U "$admin" -d "$db" -tAc \
            "select c.relkind from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'users'" 2>/dev/null)" || { printf 'unknown'; return 0; }
        if [ "$kind" = "r" ]; then
            n="$(docker exec -e PGOPTIONS="$pgopt" "$container" psql -X -U "$admin" -d "$db" -tAc 'select count(*) from public.users' 2>/dev/null)" || n=""
            if [[ "$n" =~ ^[0-9]+$ ]]; then printf '%s' "$n"; else printf 'unknown'; fi
        else
            printf '0'
        fi
        return 0
    fi
    [ "$safe" = "f" ] || { printf 'unknown'; return 0; }
    role_there="$(docker exec -e PGOPTIONS="$pgopt" "$container" psql -X -U "$admin" -d "$db" -tAc \
        "select 1 from pg_catalog.pg_roles where rolname = '$app_role'" 2>/dev/null)" || { printf 'unknown'; return 0; }
    [ "$role_there" = "1" ] || { printf 'unknown'; return 0; }
    n="$(docker exec "$container" psql -X -U "$app_role" -d "$db" -tAc 'select count(*) from public.users' 2>/dev/null)" || n=""
    if [[ "$n" =~ ^[0-9]+$ ]]; then printf '%s' "$n"; else printf 'unknown'; fi
}
