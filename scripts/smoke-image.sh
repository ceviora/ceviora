#!/usr/bin/env bash
# 本番イメージの確認（ローカルの CI gate の `--docker` の image step）:
#   1. docker build（--no-cache。cache の古い `apk upgrade` の層を使うと、修正済みの脆弱性が image に残る）
#   2. trivy image（HIGH / CRITICAL、修正版のあるもの）
#   2b. migrate image（Dockerfile の migrate stage）: build、`--network none` で prisma CLI と schema engine が動く（実行時に何も取得しない）
#   3. 使い捨ての PostgreSQL（config/postgres/init-db-prod.sql = 本番寄りの 2 role）/ Redis と同じ network で、
#      ceviora_migrate の実物の `prisma db push`（migrate image）→ ceviora_app で DML できて DDL・TRUNCATE はできない → server（node dist/server.js）と
#      worker（node dist/worker.js）のコンテナを起動し、/api/health・/login が 200、worker が動き続けることを確かめる
#
# Usage: scripts/smoke-image.sh <image tag>    （カレントディレクトリが build context）
# 秘密はすべて使い捨ての値。コンテナ・network・イメージは終了時に削除する。
set -uo pipefail

IMG="${1:?usage: scripts/smoke-image.sh <image tag>}"
N="ceviora-img-$$"
cleanup() {
  docker rm -fv "$N-app" "$N-worker" "$N-pg" "$N-redis" >/dev/null 2>&1
  docker network rm "$N" >/dev/null 2>&1
  docker rmi -f "$IMG" "$IMG-migrate" >/dev/null 2>&1
}
trap cleanup EXIT

echo "==> docker build --no-cache -t $IMG ."
DOCKER_BUILDKIT=1 docker build -q --no-cache -t "$IMG" . >/dev/null || { echo "docker build failed"; exit 1; }

if command -v trivy >/dev/null 2>&1; then
  echo "==> trivy image $IMG"
  trivy image --quiet --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 "$IMG" \
    || { echo "trivy image found HIGH / CRITICAL vulnerabilities"; exit 1; }
else
  echo "trivy not installed"; exit 1
fi

echo "==> docker build --target migrate -t $IMG-migrate ."
DOCKER_BUILDKIT=1 docker build -q --target migrate -t "$IMG-migrate" . >/dev/null || { echo "docker build --target migrate failed"; exit 1; }
echo "==> migrate image without a network: prisma --version (the schema engine is in the image)"
mv_out="$(docker run --rm --network none "$IMG-migrate" pnpm exec prisma --version 2>&1)" \
  || { echo "$mv_out" | tail -n 10; echo "prisma --version failed in the migrate image with no network"; exit 1; }
echo "$mv_out" | grep -q "Schema Engine" || { echo "$mv_out" | tail -n 10; echo "no schema engine in the migrate image"; exit 1; }

rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
PG_PASSWORD="$(rand)"; APP_PW="$(rand)"; MIG_PW="$(rand)"
docker network create "$N" >/dev/null
docker run -d --rm --name "$N-pg" --network "$N" -e POSTGRES_USER=ceviora -e "POSTGRES_PASSWORD=$PG_PASSWORD" \
  -e POSTGRES_DB=ceviora -e "CEVIORA_APP_DB_PASSWORD=$APP_PW" -e "CEVIORA_MIGRATE_DB_PASSWORD=$MIG_PW" \
  -v "$PWD/config/postgres/init-db-prod.sql:/docker-entrypoint-initdb.d/10-init-db.sql:ro" pgvector/pgvector:pg16 >/dev/null
docker run -d --rm --name "$N-redis" --network "$N" redis:7-alpine >/dev/null
# the init phase listens on the socket only; wait for TCP (the real server after the init restart)
for _ in $(seq 1 60); do docker exec "$N-pg" pg_isready -h 127.0.0.1 -U ceviora -d ceviora >/dev/null 2>&1 && break; sleep 1; done

# schema: the real `prisma db push` of the migrate image, as ceviora_migrate (the owner role), like a deploy
echo "==> prisma db push as ceviora_migrate (migrate image)"
docker run --rm --network "$N" -e NODE_ENV=production \
  -e DATABASE_URL="postgresql://ceviora_migrate:$MIG_PW@$N-pg:5432/ceviora?schema=public" "$IMG-migrate" >/tmp/ceviora-img-push-$$.log 2>&1 \
  || { tail -n 15 /tmp/ceviora-img-push-$$.log; rm -f /tmp/ceviora-img-push-$$.log; echo "prisma db push (migrate image) failed"; exit 1; }
rm -f /tmp/ceviora-img-push-$$.log
# the runtime role: DML works, DDL and TRUNCATE do not
app_psql() { docker exec -e PGPASSWORD="$APP_PW" "$N-pg" psql -X -h 127.0.0.1 -U ceviora_app -d ceviora -tA -v ON_ERROR_STOP=1 -c "$1"; }
app_psql "select count(*) from users" >/dev/null || { echo "ceviora_app cannot read users"; exit 1; }
if app_psql "truncate users" >/dev/null 2>&1 || app_psql "create table _x (a int)" >/dev/null 2>&1 || app_psql "alter table users add column _x int" >/dev/null 2>&1; then
  echo "ceviora_app can run DDL or TRUNCATE"; exit 1
fi
echo "ceviora_app: DML ok, DDL / TRUNCATE denied"

ENVS=(-e DATABASE_URL="postgresql://ceviora_app:$APP_PW@$N-pg:5432/ceviora?schema=public"
  -e REDIS_URL="redis://$N-redis:6379" -e REDIS_HOST="$N-redis" -e REDIS_PORT=6379
  -e JWT_SECRET="$(rand)" -e JWT_REFRESH_SECRET="$(rand)"
  -e UNIFIED_RATE_LIMITING=true # as docker-compose.yml passes to app
)
docker run -d --name "$N-app" --network "$N" "${ENVS[@]}" "$IMG" >/dev/null
docker run -d --name "$N-worker" --network "$N" --no-healthcheck "${ENVS[@]}" "$IMG" node dist/worker.js >/dev/null

in_app() { docker exec "$N-app" node -e "require('http').get('http://127.0.0.1:33000$1', (r) => { console.log(r.statusCode); process.exit(0); }).on('error', () => { console.log('000'); process.exit(0); })"; }
code=000
for _ in $(seq 1 60); do
  [[ "$(docker inspect -f '{{.State.Running}}' "$N-app" 2>/dev/null)" == "true" ]] || break
  code="$(in_app /api/health)"
  [[ "$code" == "200" ]] && break
  sleep 2
done
login="$(in_app /login 2>/dev/null || echo 000)"
sleep 5
worker="$(docker inspect -f '{{.State.Running}}' "$N-worker" 2>/dev/null)"
echo "server: GET /api/health -> $code, GET /login -> $login / worker running: $worker"
if [[ "$code" != "200" || "$login" != "200" || "$worker" != "true" ]]; then
  docker logs "$N-app" 2>&1 | tail -n 20
  docker logs "$N-worker" 2>&1 | tail -n 10
  exit 1
fi

# A built route must reach the bcrypt threads that server.ts registered (ADR-0027 section 3): a login for an email with no
# account runs one password check in a thread and answers 401 (503 = the password hasher is unavailable). One request,
# same origin like a browser, so neither the CSRF check nor the rate limit gets in the way.
login_post="$(docker exec "$N-app" node -e "
const body = JSON.stringify({ email: 'smoke-$(rand | head -c 12)@example.invalid', password: 'Smoke-check-Pass-123!' });
const req = require('http').request('http://127.0.0.1:33000/api/auth/login', { method: 'POST', headers: {
  Origin: 'http://127.0.0.1:33000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
  (r) => { r.resume(); console.log(r.statusCode); process.exit(0); });
req.on('error', () => { console.log('000'); process.exit(0); });
req.setTimeout(20000, () => { console.log('000'); process.exit(0); });
req.end(body);")"
echo "server: POST /api/auth/login (no such account) -> $login_post"
if [[ "$login_post" != "401" ]] || docker logs "$N-app" 2>&1 | grep -qF "the password hasher is unavailable"; then
  echo "the login route did not answer 401 for an email with no account, or logged that the password hasher is unavailable"
  docker logs "$N-app" 2>&1 | tail -n 20
  exit 1
fi
