#!/usr/bin/env bash
# On instance A only; build and test from each running image, not the shared host source tree.
set -euo pipefail
umask 077
[[ $(pwd -P) == /root/signal_scan && ${INSTANCE:-} == a && ${COMPOSE_PROJECT_NAME:-} == signal_scan ]]
[[ ${1:-} =~ ^deploy-backups/solana-fw-[[:alnum:]]{8}$ && -d $1 ]]
backup=$PWD/$1
release=${1##*/}
roles=(gateway api)
files=(src/solana-fw.ts src/signals.ts src/gmgn-fw.ts src/detail.ts src/public-export.ts src/native-fw-queue.ts src/fw-rules.ts src/poller.ts src/db.ts
  src/api.ts src/index.ts src/dashboard-snapshot.ts src/gateway/app.ts src/providers/solana.ts src/providers/solana-raw.ts src/providers/solana-fw-control.ts
  src/providers/rpc-usage.ts src/shared/rpc-key.ts src/ratelimit/gate.ts src/ratelimit/spec.ts src/ratelimit/limiter.ts src/ratelimit/types.ts)
case ${2:-full} in
  full) ;;
  history)
    roles=(gateway)
    files=(src/solana-fw.ts src/providers/solana.ts src/providers/solana-fw-control.ts)
    ;;
  *) echo 'Unknown Solana release scope' >&2; exit 1 ;;
esac
exec 9>deploy-backups/.solana-fw-deploy.lock
flock -n 9 || { echo 'Another Solana release is active' >&2; exit 1; }

compose() {
  local role=$1 file=docker-compose.gateway.yml; shift
  local args=(-p signal_scan)
  if [[ $role == api ]]; then file=docker-compose.yml; args+=(--env-file .env); fi
  if [[ -f /root/signal-scan-monitor/monitor.env ]]; then args+=(--env-file /root/signal-scan-monitor/monitor.env); fi
  docker compose "${args[@]}" -f "$file" "$@"
}

same_env() {
  compose "$1" config --format json | python3 -c '
import json, subprocess, sys
role=sys.argv[1]
inspect=lambda *args: json.loads(subprocess.check_output(["docker", *args]))[0]
env=lambda c: dict(x.split("=", 1) for x in c["Config"]["Env"])
live=inspect("inspect", "signal_scan-"+role+"-1")
base=inspect("image", "inspect", live["Image"])
planned=env(base) | json.load(sys.stdin)["services"][role]["environment"]
if not live["State"]["Running"] or any(k in planned for k in ("AUTH_DISABLED","VITE_AUTH_DISABLED")) or planned != env(live):
    sys.exit(role+": stopped, auth bypass present, or effective environment differs; refusing release")
' "$1"
}

health() {
  local url=http://127.0.0.1:8130/health
  [[ $1 == gateway ]] || url=http://127.0.0.1:8124/api/health
  for ((n=0;n<30;n++)); do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "$1 readiness failed" >&2; return 1
}

baseline_source() {
  local f
  : > "$backup/changed"; : > "$backup/absent"
  mkdir "$backup/source"
  for f in "${files[@]}"; do
    [[ -f $backup/build/$f && ! -L $backup/build/$f && ! -L server/$f ]]
    if cmp -s "$backup/build/$f" "server/$f"; then continue; fi
    printf '%s\n' "$f" >> "$backup/changed"
    if [[ -f server/$f ]]; then (cd server && cp --parents -p "$f" "$backup/source"); else printf '%s\n' "$f" >> "$backup/absent"; fi
  done
}

unchanged() {
  local role f
  for role in "${roles[@]}"; do
    [[ $(docker inspect -f '{{.Id}}' "signal_scan-$role-1") == "$(<"$backup/$role.container")" ]]
    [[ $(docker image inspect -f '{{.Id}}' "signal_scan-$role") == "$(<"$backup/$role.previous")" ]]
    same_env "$role"
  done
  while IFS= read -r f; do
    if [[ -f $backup/source/$f ]]; then cmp -s "server/$f" "$backup/source/$f"; else [[ ! -e server/$f ]]; fi
  done < "$backup/changed"
}

build_candidate() {
  local role=$1 image="signal_scan-$1" name="signal_scan-$1-1" previous
  previous=$(docker inspect -f '{{.Image}}' "$name")
  [[ $(docker image inspect -f '{{.Id}}' "$image") == "$previous" ]]
  docker inspect -f '{{.Id}}' "$name" > "$backup/$role.container"
  printf '%s\n' "$previous" > "$backup/$role.previous"
  docker image tag "$previous" "$image:$release-before"
  # Apply only the reviewed host delta to each running image; do not import the other role's unrelated code.
  local ctx="$backup/build-$role" f
  mkdir -p "$ctx/src"
  while IFS= read -r f; do
    # This release owns FW display paths in these files only. The gateway collects FW;
    # it does not serve dashboard detail, build signal rows for clients, or export FW.
    # Keep its own unrelated signals helpers (including nansenScore) on its live baseline.
    if [[ $role == gateway ]]; then
      case $f in src/signals.ts|src/detail.ts|src/public-export.ts) continue ;; esac
    fi
    mkdir -p "$ctx/$(dirname "$f")"
    if [[ -f $backup/source/$f ]]; then
      docker cp "$name:/app/$f" "$ctx/$f"
      git merge-file "$ctx/$f" "$backup/source/$f" "$backup/build/$f"
    else
      docker exec "$name" test ! -e "/app/$f"
      cp "$backup/build/$f" "$ctx/$f"
    fi
  done < "$backup/changed"
  printf 'FROM %s\nWORKDIR /app\nCOPY src/ ./src/\nRUN npm run build\n' "$image:$release-before" |
    docker buildx build --builder default --pull=false --network none --load -t "$image:$release" -f - "$ctx"
  docker image inspect -f '{{.Id}}' "$image:$release" > "$backup/$role.candidate"
  local tests=(test/solana.test.ts test/solana-fw-wire.test.ts test/solana-fw-budget.test.ts test/native-fw-queue.test.ts
    test/ratelimit/limiter.test.ts test/ratelimit/gate.test.ts test/ratelimit/solana-via-layer.test.ts)
  # The API owns the dashboard contract; the gateway is the collector, not the dashboard reader.
  if [[ $role == api ]]; then tests+=(test/solana-fw.test.ts test/signal-page.test.ts); else tests+=(test/gateway/market-subscriptions.test.ts); fi
  if ! docker run --rm --network none --mount "type=bind,src=$backup/verify/test,dst=/app/test,readonly" \
      --mount "type=bind,src=$backup/verify/src,dst=/src,readonly" \
      --mount "type=bind,src=$backup/verify/package.json,dst=/package.json,readonly" \
      "$image:$release" node --import tsx --test --test-reporter=tap "${tests[@]}" > "$backup/$role.tests" 2>&1; then
    grep -B15 -A6 '^not ok' "$backup/$role.tests" >&2 || true
    echo "Candidate $role failed; retained $backup/$role.tests" >&2; return 1
  fi
  printf '%s candidate: %s\n' "$role" "$(<"$backup/$role.candidate")"
  grep -E '^# (tests|pass|fail|skipped|cancelled) ' "$backup/$role.tests"
}

restore() {
  local f role failed=0
  while IFS= read -r f; do
    if [[ -f $backup/source/$f ]]; then cp -p "$backup/source/$f" "server/$f" || failed=1
    elif [[ -f server/$f ]] && cmp -s "server/$f" "$backup/build/$f"; then unlink "server/$f" || failed=1; fi
  done < "$backup/changed"
  for role in "${roles[@]}"; do
    [[ -f $backup/$role.promoting ]] || continue
    docker image tag "$(<"$backup/$role.previous")" "signal_scan-$role" && \
      compose "$role" up -d --no-deps --no-build --force-recreate "$role" && health "$role" || failed=1
  done
  if ((failed)); then echo "Rollback needs operator attention: $backup" >&2; return 1; fi
  printf 'Prior source and active images restored; assets: %s\n' "$backup"
}

on_exit() {
  local status=$?; trap - EXIT HUP INT TERM
  if ((status)); then set +e; restore || exit 2; fi
  exit "$status"
}

sample() {
  # Observe a naturally scheduled scan. Never clear a reservation, bypass the limiter or invoke a paid RPC here.
  docker exec signal_scan-gateway-1 node -e '
const db=new (require("better-sqlite3"))("/market-data/market.db", {readonly:true,fileMustExist:true});
const sql="SELECT response_at,response_json FROM metric_poll_cache WHERE chain=? AND kind=? AND response_at>=? ORDER BY response_at DESC";
for(const row of db.prepare(sql).iterate("sol","solanaFw",Number(process.argv[1]))) {
  const s=JSON.parse(row.response_json);
  if(s.generatedAt!==row.response_at || !Number.isInteger(s.holderPages) || s.holderPages<1 || !(s.checkedWallets>0) || !Number.isFinite(s.pct) || s.pct<0 || s.pct>100) continue;
  console.log(JSON.stringify({response_at:row.response_at,holderPages:s.holderPages,checked:s.checkedWallets,cacheHits:s.checkedWallets-s.uncachedWallets,fresh:s.freshWallets,credits:s.credits,durationMs:s.durationMs}));process.exit(0);
}
process.exit(3)' "$1"
}

bridge_id=$(docker inspect -f '{{.Id}}:{{.State.StartedAt}}:{{.State.Running}}' signal_scan-fomo-prod-1)
[[ $bridge_id == *:true ]]
curl -fsS --max-time 5 http://127.0.0.1:8131/health >/dev/null
[[ ! -e $backup/changed ]]
for role in "${roles[@]}"; do same_env "$role"; done
baseline_source
for role in "${roles[@]}"; do build_candidate "$role"; done
unchanged
trap on_exit EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
while IFS= read -r f; do install -D -m 0644 "$backup/build/$f" "server/$f"; done < "$backup/changed"
for role in "${roles[@]}"; do
  touch "$backup/$role.promoting"
  docker image tag "signal_scan-$role:$release" "signal_scan-$role"
  compose "$role" up -d --no-deps --no-build --force-recreate "$role"
  health "$role"
  [[ $(docker inspect -f '{{.Image}}' "signal_scan-$role-1") == "$(<"$backup/$role.candidate")" ]]
done
# A sample written by the old process during recreation cannot verify this candidate.
since=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' signal_scan-gateway-1)" +%s%3N)
[[ $(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8124/api/exports/cas.csv) == 401 ]]
[[ $(docker inspect -f '{{.Id}}:{{.State.StartedAt}}:{{.State.Running}}' signal_scan-fomo-prod-1) == "$bridge_id" ]]
curl -fsS --max-time 5 http://127.0.0.1:8131/health >/dev/null
for role in "${roles[@]}"; do same_env "$role"; done
printf 'API and gateway ready; awaiting a scheduled Solana V2 sample. Assets: %s\n' "$backup"
for ((i=0;i<90;i++)); do
  if sample "$since" > "$backup/first-sample.json"; then cat "$backup/first-sample.json"; echo "Solana V2 verified on instance A: $backup"; exit 0;
  else rc=$?; [[ $rc == 3 ]] || exit "$rc"; fi
  sleep 10
done
echo 'No usable V2 sample within 15 minutes; reverting this promotion' >&2
exit 1
