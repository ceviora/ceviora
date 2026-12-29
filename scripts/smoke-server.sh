#!/usr/bin/env bash
# 本番の起動経路の確認: `pnpm build` の出力（.next と dist/server.js）を NODE_ENV=production で起動し、
# /api/health と /login が 200 を返すことを確かめる。ローカルの CI gate の server-start step から呼ばれる。
#
# Usage: scripts/smoke-server.sh <port>
#   呼び出し側が設定するもの: DATABASE_URL、REDIS_HOST / REDIS_PORT（使い捨てのコンテナ）
#   このスクリプトが使い捨ての値を入れるもの: JWT_SECRET / JWT_REFRESH_SECRET、
#   （.env の値や開発用の秘密には頼らない。.env は開発用の値なので本番モードの確認に使わない）
#   SMOKE_WAIT（既定 90 秒）、SMOKE_LOG（既定は mktemp）
set -uo pipefail

PORT="${1:?usage: scripts/smoke-server.sh <port>}"
WAIT="${SMOKE_WAIT:-90}"
LOG="${SMOKE_LOG:-$(mktemp "${TMPDIR:-/tmp}/ceviora-smoke.XXXXXX.log")}"

[[ -f dist/server.js && -f .next/BUILD_ID ]] || { echo "dist/server.js または .next/BUILD_ID がありません（先に pnpm build）"; exit 1; }

http_code() { curl -s -o /dev/null --max-time 5 -w '%{http_code}' "http://127.0.0.1:$PORT$1" || true; }

# 起動前から誰かがこのポートで応答しているなら、その応答を自分のサーバーのものと取り違えるので失敗にする
if [[ "$(http_code /api/health)" != "000" ]]; then
  echo "port $PORT is already in use"; exit 1
fi

rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# 自分のプロセスグループで起動し、終了時にグループごと止める（子プロセスを残さない）。
# .env は読ませない（lib/load-env.ts は既に設定された変数を上書きしないので、ここで渡す値が優先される）。
# The unified rate limiter is on, as in production (docker-compose.yml passes UNIFIED_RATE_LIMITING=true to app).
env NODE_ENV=production PORT="$PORT" UNIFIED_RATE_LIMITING=true \
  JWT_SECRET="$(rand)" JWT_REFRESH_SECRET="$(rand)" \
  setsid node dist/server.js >"$LOG" 2>&1 &
PID=$!
trap 'kill -- -"$PID" 2>/dev/null; sleep 1; kill -9 -- -"$PID" 2>/dev/null' EXIT

owns_port() { ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -q "pid=$PID,"; }

code=000
for _ in $(seq 1 "$WAIT"); do
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "server exited before becoming ready"; tail -n 30 "$LOG"; exit 1
  fi
  if grep -q "EADDRINUSE" "$LOG"; then
    echo "server could not bind port $PORT"; tail -n 30 "$LOG"; exit 1
  fi
  code="$(http_code /api/health)"
  [[ "$code" == "200" ]] && break
  sleep 1
done

login="$(http_code /login)"
echo "GET /api/health -> $code"
echo "GET /login -> $login"
echo "GET / -> $(http_code /)"

if ! owns_port; then
  echo "port $PORT is not served by the started server (pid $PID)"; tail -n 30 "$LOG"; exit 1
fi
if [[ "$code" != "200" || "$login" != "200" ]]; then
  tail -n 30 "$LOG"; exit 1
fi

# server.ts marks the process as normalizing client-address headers; a route bundle must see that mark. A route that
# calls getClientIp() (the CSP report endpoint: no auth, no database) must not log that the address is unknown.
csp="$(curl -s -o /dev/null --max-time 5 -w '%{http_code}' -X POST -H 'content-type: application/json' \
  -d '{"csp-report":{"blockedURI":"smoke"}}' "http://127.0.0.1:$PORT/api/security/csp-report" || true)"
echo "POST /api/security/csp-report -> $csp"
sleep 1
if [[ "$csp" != "200" ]]; then
  echo "the CSP report route did not answer 200"; tail -n 30 "$LOG"; exit 1
fi
if grep -qF "The client address is unknown: this process did not start through server.ts, so client address headers are not trusted" "$LOG"; then
  echo "a route bundle does not see the client-address mark (server.ts)"; tail -n 30 "$LOG"; exit 1
fi
# A built route must reach the bcrypt threads that server.ts registered (ADR-0027 section 3): a login for an email with no
# account runs one password check in a thread and answers 401. A 503 means the hasher is unavailable (not registered in
# the route bundle, or the threads fail). One request only, same origin like a browser, so neither the CSRF check nor the
# rate limit gets in the way.
smoke_email="smoke-$(rand | head -c 12)@example.invalid"
login_code="$(curl -s -o /dev/null --max-time 20 -w '%{http_code}' -X POST \
  -H "Origin: http://127.0.0.1:$PORT" -H 'Sec-Fetch-Site: same-origin' -H 'Content-Type: application/json' \
  -d "{\"email\":\"$smoke_email\",\"password\":\"Smoke-check-Pass-123!\"}" "http://127.0.0.1:$PORT/api/auth/login" || true)"
echo "POST /api/auth/login (no such account) -> $login_code"
if [[ "$login_code" != "401" ]]; then
  echo "the login route did not answer 401 for an email with no account (503: the password hasher is unavailable)"; tail -n 30 "$LOG"; exit 1
fi
if grep -qF "the password hasher is unavailable" "$LOG"; then
  echo "the login route logged that the password hasher is unavailable"; tail -n 30 "$LOG"; exit 1
fi
# With the limiter on, a route behind it must still reach its own auth check (401 without a token), the limiter must
# not fail (#367: a limiter error answers 503 on every management route and the GitHub webhook), and it must be on: a
# 401 alone also comes back when the flag never reached the server. Anonymous reads allow 20 a minute (READ_LIMITS), so
# a 429 must come within 25 requests; until then every answer is the route's own 401.
limited=""
for i in $(seq 1 25); do
  c="$(http_code /api/notifications/unread-count)"
  if [[ "$c" == "429" ]]; then limited="$i"; break; fi
  if [[ "$c" != "401" ]]; then
    echo "GET /api/notifications/unread-count #$i -> $c (expected 401, or 429 once the limit is reached)"; tail -n 30 "$LOG"; exit 1
  fi
done
if [[ -z "$limited" ]]; then
  echo "the unified rate limiter is not on: no 429 in 25 anonymous requests"; tail -n 30 "$LOG"; exit 1
fi
if (( limited < 2 )); then
  echo "no 401 before the 429: the counter of this route was not fresh, so its own auth check was not reached"; tail -n 30 "$LOG"; exit 1
fi
echo "GET /api/notifications/unread-count (no token): 401, then 429 at request #$limited"
if grep -qF "Unified rate limiter error" "$LOG"; then
  echo "the unified rate limiter failed"; tail -n 30 "$LOG"; exit 1
fi
echo "log: $LOG"
