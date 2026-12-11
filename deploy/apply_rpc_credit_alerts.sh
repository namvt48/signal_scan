#!/usr/bin/env bash
# Build on each running role; do not sync the shared source tree into all images.
set -euo pipefail
umask 077
[[ $PWD == /root/signal_scan && ${INSTANCE:-} == a && ${COMPOSE_PROJECT_NAME:-} == signal_scan ]]
[[ ${1:-} =~ ^deploy-backups/rpc-credit-[[:alnum:]]{8}$ && -d $1 ]]
b=$PWD/$1; release=${1##*/}; watcher=/opt/wallet-watch
exec 9>deploy-backups/.rpc-credit.lock
flock -n 9 || { echo 'Another RPC credit release is active' >&2; exit 1; }
case ${2:-all} in
  all) roles=(monitor api gateway);;
  watcher)
    roles=()
    [[ $(awk '{print $2}' "$b/baseline" | sort) == $'watchers/common/config.py\nwatchers/sol/feed.py' ]] || { echo 'Watcher-only release must pin exactly its two sources' >&2; exit 1; };;
  *) echo 'Unknown RPC credit release scope' >&2; exit 1;;
esac
declare -A names=([api]=signal_scan-api-1 [gateway]=signal_scan-gateway-1 [monitor]=signal_scan_monitor-monitor-1)
declare -A urls=([api]=8124/api/health [gateway]=8130/health [monitor]=8126/healthz)
declare -A before candidate images

compose() {
  local role=$1; shift
  local args=(-p signal_scan -f docker-compose.gateway.yml)
  case $role in
    api) args=(-p signal_scan -f docker-compose.yml --env-file .env);;
    monitor) args=(-p signal_scan_monitor -f docker-compose.monitor.yml);;
  esac
  docker compose "${args[@]}" --env-file /root/signal-scan-monitor/monitor.env "$@"
}

unchanged_env() {
  local role=$1
  compose "$role" config --format json | python3 -c '
import json,subprocess,sys
role,name=sys.argv[1:]; service=json.load(sys.stdin)["services"][role]
get=lambda *args: json.loads(subprocess.check_output(["docker",*args]))[0]
env=lambda c: dict(s.split("=",1) for s in c["Config"]["Env"])
c=get("inspect",name); live=env(c); planned=env(get("image","inspect",c["Image"]))|service.get("environment",{})
if not c["State"]["Running"] or live!=planned or {"AUTH_DISABLED","VITE_AUTH_DISABLED"} & live.keys(): sys.exit(role+": stopped, environment changed, or auth bypass present")
' "$role" "${names[$role]}"
}

bridge() {
  [[ $(docker inspect -f '{{.Id}} {{.State.Running}}' signal_scan-fomo-prod-1) == "$(awk '$1=="signal_scan-fomo-prod-1"{print $2}' "$b/parents") true" ]]
  # The monitor treats budget pacing with a valid token as healthy. Never reset the FOMO guard.
  curl -sS --max-time 5 http://127.0.0.1:8131/health | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x.get("ok") is True or (x.get("guard",{}).get("state")=="budget_exhausted" and (x.get("tokenExpiresInSeconds") or 0)>0), "FOMO bridge is not ready or budget-paced"'
}

pin_images() {
  local r name parent
  bridge
  for r in monitor api gateway; do
    name=${names[$r]}; parent=$(docker inspect -f '{{.Id}} {{.Image}}' "$name")
    grep -Fxq "$name $parent" "$b/parents" || { echo "$r changed since preflight" >&2; return 1; }
    images[$r]=$(docker inspect -f '{{.Config.Image}}' "$name"); before[$r]=${parent#* }
    [[ $(docker image inspect -f '{{.Id}}' "${images[$r]}") == "${before[$r]}" ]]
    unchanged_env "$r"
  done
  systemctl is-active --quiet wallet-watch.service
}

# Host manifest paths are restricted to this release's sources; absent means new file.
source_path() {
  case $1 in
    server/src/api.ts|server/src/config.ts|server/src/gateway/app.ts|server/src/shared/rpc-key.ts|\
    server/src/providers/evm.ts|server/src/providers/helius-usage.ts|server/src/providers/rpc-key-inventory.ts|server/src/providers/rpc-usage.ts|server/src/providers/solana.ts|\
    server/src/monitor/collector.ts|server/src/monitor/ops-alerts.ts|server/src/monitor/resource-alerts.ts|server/src/monitor/rpc-key-inventory.ts|server/src/monitor/solana-credit.ts|\
    server/src/monitor/store.ts|server/src/monitor/types.ts) printf '%s/%s' "$PWD" "$1";;
    watchers/common/config.py|watchers/sol/feed.py) printf '%s/%s' "$watcher" "$1";;
    *) echo "Unexpected release path: $1" >&2; return 1;;
  esac
}

pin_sources() {
  local hash f dst
  while read -r hash f; do
    dst=$(source_path "$f"); [[ -f $b/host/$f && ! -L $b/host/$f && ! -L $dst ]]
    if [[ $hash == MISSING ]]; then [[ ! -e $dst ]]; else printf '%s  %s\n' "$hash" "$dst" | sha256sum -c --status; fi || { echo "Host baseline changed: $f" >&2; return 1; }
  done < "$b/baseline"
}

build_role() {
  local r=$1 image=${images[$1]} f
  docker image tag "${before[$r]}" "$image:$release-before"
  printf 'FROM %s\nWORKDIR /app\nCOPY src/ ./src/\nRUN npm run build\n' "$image:$release-before" |
    docker buildx build --builder default --pull=false --network none --load -q -t "$image:$release" -f - "$b/$r"
  candidate[$r]=$(docker image inspect -f '{{.Id}}' "$image:$release")
  local args=(--rm --network none --mount "type=bind,src=$b/verify,dst=/app/test,readonly") tests
  if [[ $r == monitor ]]; then
    tests=(test/{ops-alerts,resource-alerts,resource-alert-integration}.test.ts)
  else
    # Integration fixtures use the actual candidate monitor logic, not the old monitor bundled with an API image.
    for f in "$b"/monitor/src/monitor/*.ts; do args+=(--mount "type=bind,src=$f,dst=/app/src/monitor/${f##*/},readonly"); done
    tests=(test/{solana,solana-rpc-attribution,rpc-key-inventory,helius-usage}.test.ts)
  fi
  if ! docker run "${args[@]}" "$image:$release" node --import tsx --test --test-reporter=tap "${tests[@]}" > "$b/$r.tests" 2>&1; then
    grep -A15 '^not ok' "$b/$r.tests" >&2 || true; echo "$r acceptance failed: $b/$r.tests" >&2; return 1
  fi
  printf '%s candidate=%s ' "$r" "${candidate[$r]}"; grep '^# pass ' "$b/$r.tests"
}

wait_ready() {
  local r=$1
  for ((i=0;i<30;i++)); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${urls[$r]}" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "$r readiness failed" >&2; return 1
}

restart_watcher() {
  local unit=wallet-watch.service pid restarts started i
  systemctl restart "$unit" || return 1
  pid=$(systemctl show "$unit" -p MainPID --value); restarts=$(systemctl show "$unit" -p NRestarts --value)
  started=$(date +%s)
  for ((i=0;i<45;i++)); do
    if ! systemctl is-active --quiet "$unit" || [[ $pid == 0 || $pid != "$(systemctl show "$unit" -p MainPID --value)" || $restarts != "$(systemctl show "$unit" -p NRestarts --value)" ]]; then
      echo 'Watcher exited or restarted during readiness' >&2; return 1
    fi
    if (( i >= 5 )) && [[ -f $watcher/heartbeat && $(stat -c %Y "$watcher/heartbeat") -gt $started ]]; then
      echo "Watcher ready: stable pid=$pid, fresh heartbeat"; return 0
    fi
    sleep 2
  done
  echo 'No fresh watcher heartbeat after restart' >&2; return 1
}

restore_on_failure() {
  local rc=$? f dst r failed=0; trap - EXIT HUP INT TERM
  if ((rc==0)); then return; fi
  set +e
  while read -r f; do
    dst=$(source_path "$f"); if [[ -f $b/before/$f ]]; then cp -p "$b/before/$f" "$dst" || failed=1
    elif cmp -s "$b/host/$f" "$dst"; then unlink "$dst" || failed=1; fi
  done < "$b/installing"
  if [[ -f $b/watcher.restarting ]]; then restart_watcher || failed=1; fi
  for r in gateway api monitor; do
    [[ -f $b/$r.promoting ]] || continue
    docker image tag "${before[$r]}" "${images[$r]}" && compose "$r" up -d --no-deps --no-build --force-recreate "$r" && wait_ready "$r" || failed=1
  done
  if ((failed)); then echo "Rollback needs attention: $b" >&2; exit 2; fi
  echo "Restored previous release: $b" >&2; exit "$rc"
}

pin_images; pin_sources
for r in "${roles[@]}"; do build_role "$r"; done
# Test the watcher overlay against the actual installed Python modules, without loading its service environment.
mkdir "$b/watcher-test"
(cd "$watcher" && find watchers -type f -name '*.py' -print0 | tar -cf - --null -T -) | tar -xf - -C "$b/watcher-test"
cp "$b/host/watchers/common/config.py" "$b/watcher-test/watchers/common/config.py"; cp "$b/host/watchers/sol/feed.py" "$b/watcher-test/watchers/sol/feed.py"
cp "$b"/verify/test_sol_*.py "$b/watcher-test/watchers/"
cp "$watcher/wallet_watch.py" "$b/watcher-test/"
(cd "$b/watcher-test" && "$watcher/venv/bin/python" wallet_watch.py --help >/dev/null && "$watcher/venv/bin/python" -m unittest watchers.test_sol_rpc_credit watchers.test_sol_ws_refresh) > "$b/watcher.tests" 2>&1 || { tail -25 "$b/watcher.tests" >&2; exit 1; }
grep -E '^Ran |^OK$' "$b/watcher.tests"
pin_images; pin_sources
mkdir "$b/before"; : > "$b/installing"
while read -r hash f; do
  dst=$(source_path "$f"); if [[ $hash != MISSING ]]; then mkdir -p "$b/before/${f%/*}"; cp -p "$dst" "$b/before/$f"; fi
done < "$b/baseline"
trap restore_on_failure EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
while read -r _ f; do
  dst=$(source_path "$f"); printf '%s\n' "$f" >> "$b/installing"; install -D -m 0644 "$b/host/$f" "$dst"
done < "$b/baseline"
for r in "${roles[@]}"; do
  unchanged_env "$r"; touch "$b/$r.promoting"
  docker image tag "${candidate[$r]}" "${images[$r]}"; compose "$r" up -d --no-deps --no-build --force-recreate "$r"; wait_ready "$r"
  [[ $(docker inspect -f '{{.Image}}' "${names[$r]}") == "${candidate[$r]}" ]]; unchanged_env "$r"; echo "promoted $r"
done
touch "$b/watcher.restarting"; restart_watcher
[[ $(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8124/api/exports/cas.csv) == 401 ]]
bridge
printf 'Production A: promoted %s. Rollback assets: %s\n' "${roles[*]:+${roles[*]} }wallet-watch" "$b"
