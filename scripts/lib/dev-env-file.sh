# sourced only (no shebang, not executable): used by start-dev.sh, reset-dev.sh and scripts/dev-db-migrate-role.sh.
#
# ensure_redis_password  appends a random REDIS_PASSWORD to an existing .env that has none (an existing value is kept;
#                      a value that was published in this repository (sha256 denylist) is replaced with a random one;
#                      the value is never printed). Redis refuses to start without it (docker-compose.dev.yml).
# random_hex <bytes>   prints 2*<bytes> random hex characters; fails (and prints nothing) if no source works
# write_fresh_dev_env  writes a fresh dev .env in the current directory after a hard reset (mode 600 from the moment the
#                      file exists). The database passwords and the JWT signing key are random per environment; nothing
#                      secret is written in this file, and no secret is passed to another process as an argument.

random_hex() {
    local n="${1:?random_hex needs a byte count}" v
    v="$(openssl rand -hex "$n" 2>/dev/null || node -e "process.stdout.write(require('crypto').randomBytes($n).toString('hex'))" 2>/dev/null)" || return 1
    [ "${#v}" -eq $((n * 2)) ] || return 1
    printf '%s' "$v"
}

write_fresh_dev_env() {
    local tpl jwt_secret_value app_db_password_value admin_db_password_value redis_password_value
    # Generate first: if any value cannot be made, stop before an .env with placeholders (or empty secrets) exists
    jwt_secret_value="$(random_hex 48)" || { echo "write_fresh_dev_env: cannot generate JWT_SECRET" >&2; return 1; }
    app_db_password_value="$(random_hex 24)" || { echo "write_fresh_dev_env: cannot generate the app DB password" >&2; return 1; }
    admin_db_password_value="$(random_hex 24)" || { echo "write_fresh_dev_env: cannot generate the admin DB password" >&2; return 1; }
    redis_password_value="$(random_hex 24)" || { echo "write_fresh_dev_env: cannot generate the Redis password" >&2; return 1; }
    tpl="$(cat << 'EOF'
# Database
# The app connects as the ceviora_app role (config/postgres/init-db.sql creates it when the volume is first started);
# ceviora is the bootstrap superuser, kept for administration. Both passwords are generated when this file is written.
DATABASE_URL="postgresql://ceviora_app:__GENERATED_APP_DB_PASSWORD__@localhost:35433/ceviora_dev?schema=public"
CEVIORA_APP_DB_PASSWORD=__GENERATED_APP_DB_PASSWORD__
POSTGRES_PASSWORD=__GENERATED_ADMIN_DB_PASSWORD__

# JWT Secret (Change in production!)
JWT_SECRET=__GENERATED_JWT_SECRET__
JWT_EXPIRES_IN="15m"
REFRESH_TOKEN_EXPIRES_IN="30d"

# Redis
REDIS_HOST="localhost"
REDIS_PORT="36379"
REDIS_URL="redis://localhost:36379"
REDIS_PASSWORD=__GENERATED_REDIS_PASSWORD__

# Email (Optional - for production)
# EMAIL_FROM="noreply@example.invalid"

# Feature Flags
CRAWLER_METRICS_ENABLED="true"
EOF
)"
    # Hex is URL-safe (the app password sits inside DATABASE_URL). Substitution happens in bash, not in sed arguments.
    tpl="${tpl//__GENERATED_JWT_SECRET__/$jwt_secret_value}"
    tpl="${tpl//__GENERATED_APP_DB_PASSWORD__/$app_db_password_value}"
    tpl="${tpl//__GENERATED_ADMIN_DB_PASSWORD__/$admin_db_password_value}"
    tpl="${tpl//__GENERATED_REDIS_PASSWORD__/$redis_password_value}"
    ( umask 077; printf '%s\n' "$tpl" > .env ) || return 1
    chmod 600 .env
}

# sha256 of values that were published in this repository (empty). The hashes of the old fixed Redis values were taken out
# before the OSS publication (an unsalted sha256 of a low-entropy value gives the value back): the dev Redis passwords were
# replaced on 2026-11-21. The list is empty on purpose, not by omission: there is nothing left to replace. A REDIS_PASSWORD that matches a listed hash is replaced; extra hashes (space separated) can be
# injected with CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256 (the tests use it).
_PUBLISHED_REDIS_PASSWORD_SHA256=""

# _sha256_of <value>  prints the sha256; returns 1 when neither sha256sum nor shasum exists (the caller fails closed)
_sha256_of() {
    local out
    if command -v sha256sum >/dev/null 2>&1; then
        out="$(printf '%s' "$1" | sha256sum)" || return 1
    elif command -v shasum >/dev/null 2>&1; then
        out="$(printf '%s' "$1" | shasum -a 256)" || return 1
    else
        return 1
    fi
    printf '%s' "${out%% *}"
}

# _is_published_redis_password <value>  0 = on the denylist, 1 = not on it, 2 = cannot tell (no sha256 tool)
_is_published_redis_password() {
    local h denied
    h="$(_sha256_of "$1")" || return 2
    for denied in $_PUBLISHED_REDIS_PASSWORD_SHA256 ${CEVIORA_REDIS_PASSWORD_DENYLIST_SHA256:-}; do
        [ "$h" = "$denied" ] && return 0
    done
    return 1
}

# _env_value_raw <NAME>  the value text of the last NAME line in ./.env (separator = or :, spaces around it allowed, as
# compose and dotenv accept "KEY = value" and "KEY: value"; CR removed, leading whitespace trimmed)
_env_value_raw() {
    local line v
    line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" .env | tail -n 1)" || true
    v="${line#*[=:]}"
    v="${v//$'\r'/}"
    printf '%s' "${v#"${v%%[![:space:]]*}"}"
}

# _env_value <NAME>  the effective value, read the way compose does (a value outside the allowed character set is rejected by the
# caller: readers differ on the others). A value that starts with a quote runs to the
# matching closing quote (anything after it is ignored); an unquoted value ends at whitespace followed by "#" (a
# comment). Prints nothing when unset or empty.
_env_value() {
    local v
    v="$(_env_value_raw "$1")"
    case "$v" in
        \"*) v="${v#\"}"; v="${v%%\"*}" ;;
        \'*) v="${v#\'}"; v="${v%%\'*}" ;;
        \#*) v="" ;;
        *) v="${v%%[[:space:]]#*}"; v="${v%"${v##*[![:space:]]}"}" ;;
    esac
    printf '%s' "$v"
}

# _url_password <url>  prints the decoded password part of redis://user:password@host (nothing if there is none)
_url_password() {
    local pw
    if [[ "$1" =~ ^[A-Za-z][A-Za-z0-9+.-]*://[^:@/]*:([^@/]+)@ ]]; then
        pw="${BASH_REMATCH[1]}"
        pw="${pw//\\/\\\\}"
        printf '%b' "${pw//%/\\x}"
    fi
}

_redis_cannot_check_msg() {
    echo "ensure_redis_password: cannot check the password (sha256sum or shasum is needed); nothing was changed." >&2
}

# _check_redis_url_password <REDIS_PASSWORD value>  REDIS_URL takes precedence over REDIS_PASSWORD in
# lib/config/redis.config.ts, and docker-compose.dev.yml needs REDIS_PASSWORD: a password inside the URL must be the
# same as REDIS_PASSWORD and not a published one. Returns 1 (with a fixed message, no values) otherwise.
_check_redis_url_password() {
    local url_pw rc=0
    url_pw="$(_url_password "$(_env_value REDIS_URL)")"
    [ -n "$url_pw" ] || return 0
    _is_published_redis_password "$url_pw" || rc=$?
    if [ "$rc" -eq 2 ]; then
        _redis_cannot_check_msg
        return 1
    fi
    if [ "$rc" -eq 0 ]; then
        echo "ensure_redis_password: REDIS_URL in .env carries a password that was published in this repository; remove the password from REDIS_URL and set REDIS_PASSWORD." >&2
        return 1
    fi
    if [ -z "$1" ]; then
        echo "ensure_redis_password: REDIS_URL in .env carries a password but REDIS_PASSWORD is not set; write REDIS_PASSWORD with the same value as in REDIS_URL (nothing was generated)." >&2
        return 1
    fi
    if [ "$url_pw" != "$1" ]; then
        echo "ensure_redis_password: the password in REDIS_URL and REDIS_PASSWORD in .env differ; make them the same value (nothing was changed)." >&2
        return 1
    fi
}

# _write_redis_password <true|false: replacing a published value>  rewrites .env without any REDIS_PASSWORD line and
# with a new random one at the end (atomically, mode 600). The other lines are kept byte for byte.
_write_redis_password() {
    local v tmp rc=0
    v="$(random_hex 24)" || { echo "ensure_redis_password: cannot generate REDIS_PASSWORD" >&2; return 1; }
    tmp="$(umask 077; mktemp .env.XXXXXX)" || return 1
    # Drop every REDIS_PASSWORD line (empty duplicates would shadow the new one). grep: 1 = nothing left, 2+ = error
    grep -Ev '^[[:space:]]*(export[[:space:]]+)?REDIS_PASSWORD[[:space:]]*[=:]' .env > "$tmp" || rc=$?
    if [ "$rc" -ge 2 ]; then
        rm -f "$tmp"
        echo "ensure_redis_password: cannot read .env; nothing was changed." >&2
        return 1
    fi
    # A last line without a newline would swallow the appended variable
    if [ -s "$tmp" ] && [ -n "$(tail -c 1 "$tmp")" ]; then
        printf '\n' >> "$tmp"
    fi
    printf 'REDIS_PASSWORD=%s\n' "$v" >> "$tmp" || { rm -f "$tmp"; return 1; }
    chmod 600 "$tmp"
    mv "$tmp" .env || { rm -f "$tmp"; return 1; }
    chmod 600 .env
    if [ "$1" = true ]; then
        echo "Replaced a REDIS_PASSWORD that was published in this repository with a generated one in .env (recreate the redis containers to apply it)." >&2
    else
        echo "Added a generated REDIS_PASSWORD to .env (recreate the redis containers to apply it)." >&2
    fi
}

ensure_redis_password() {
    [ -f .env ] || return 0
    if [ ! -r .env ] || [ ! -w .env ]; then
        echo "ensure_redis_password: .env is not readable and writable; nothing was changed." >&2
        return 1
    fi
    local current rc=0 replaced=false
    current="$(_env_value REDIS_PASSWORD)"
    _check_redis_url_password "$current" || return 1
    if [ -n "$current" ]; then
        _is_published_redis_password "$current" || rc=$?
        case "$rc" in
            2)
                _redis_cannot_check_msg
                return 1
                ;;
            0) replaced=true ;;
            *)
                if [[ ! "$current" =~ ^[A-Za-z0-9_.~+/=-]+$ ]]; then
                    echo 'ensure_redis_password: REDIS_PASSWORD must not contain characters outside the allowed set. 英数字と `_.~+/=-` 以外は使わない（compose・Next・dotenv で読み方が違う）。行を消せば乱数で作り直す。REDIS_URL に password があればそれも外す。' >&2
                    return 1
                fi
                chmod 600 .env
                return 0
                ;;
        esac
    fi
    _write_redis_password "$replaced"
}
