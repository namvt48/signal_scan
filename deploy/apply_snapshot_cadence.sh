#!/usr/bin/env bash
# Runs on A. Every build inherits the pinned live image. No production mount,
# runtime credential, provider call or Telegram message is used in candidate tests.
set -Eeuo pipefail
root=/root/signal_scan; cd "$root"; rel=$(realpath "$1")
[[ $rel =~ ^/root/signal_scan/deploy-backups/snapshot-cadence-[a-zA-Z0-9]{8}$ ]]
umask 077; stamp=$(basename "$rel" | tr '[:upper:]' '[:lower:]')
exec 8>/run/lock/signal-scan-snapshot-cadence.lock; flock -n 8
mf=/root/signal-scan-monitor/monitor.env
case $(<deploy/bluegreen/public-api-active) in blue) suffix='';; green) suffix=-green;; *) exit 2;; esac
public=(public-api"$suffix" public-api-export-main"$suffix" public-api-export-fomo"$suffix")
roles=(monitor api gateway "${public[@]}")
compose() {
  local role=$1; shift
  case $role in
    api|web) docker compose -p signal_scan --env-file .env --env-file "$mf" -f docker-compose.yml "$@";;
    gateway) docker compose -p signal_scan --env-file "$mf" -f docker-compose.gateway.yml "$@";;
    monitor) docker compose -p signal_scan_monitor --env-file "$mf" -f docker-compose.monitor.yml "$@";;
    public-*) docker compose -p signal_scan_public_api -f docker-compose.public-api.yml "$@";;
    *) return 2;;
  esac
}
project() { case $1 in public-*) echo signal_scan_public_api;; monitor) echo signal_scan_monitor;; *) echo signal_scan;; esac; }
image() { printf '%s-%s' "$(project "$1")" "$1"; }
container() { printf '%s-1' "$(image "$1")"; }
# Preserve the two instance-A switches supplied by its original Makefile invocation.
live_setting() { docker inspect signal_scan-api-1 | python3 -c 'import json,sys; print(dict(x.split("=",1) for x in json.load(sys.stdin)[0]["Config"]["Env"])[sys.argv[1]])' "$1"; }
SHOW_FOMO=$(live_setting SHOW_FOMO); FOMO_SUPPORTED_CHAINS=$(live_setting FOMO_SUPPORTED_CHAINS); export SHOW_FOMO FOMO_SUPPORTED_CHAINS
check_env() {
  local role=$1 service=${2:-$1}
  compose "$role" config --format json | python3 -c '
import json,subprocess,sys
r,s,name=sys.argv[1:]; services=json.load(sys.stdin)["services"]; obj=lambda *a: json.loads(subprocess.check_output(["docker",*a]))[0]
live=obj("inspect",name); base=obj("image","inspect",live["Image"]); env=lambda o:dict(x.split("=",1) for x in o["Config"]["Env"]); was=env(live); new=env(base)|services[s]["environment"]
assert live["State"]["Running"] and not ({"VITE_AUTH_DISABLED","AUTH_DISABLED"} & (was.keys()|new.keys())),r+": stopped or auth bypass present"
if r.startswith("public-api") and "export" not in r:
    was.pop("RELEASE_ID",None); new.pop("RELEASE_ID",None)
    if s!=r:
        for k in ("PUBLIC_API_INTERNAL_URL","PUBLIC_API_FOMO_INTERNAL_URL"):
            assert new[k]==(was[k].replace("-green:",":") if r.endswith("-green") else was[k].replace(":3001","-green:3001")),k
            del was[k],new[k]
diff=sorted(k for k in was.keys()|new.keys() if was.get(k)!=new.get(k)); assert not diff,r+" effective env differs: "+str(diff)
if r=="monitor": assert all(new.get(k) for k in ("TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID")),"Telegram destination not configured"
' "$role" "$service" "$(container "$role")"
}
check_host() {
  local sum file
  while read -r sum file; do
    [[ $file =~ ^([A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.ts$ && ! -L server/src/$file ]]
    if [[ $sum == absent ]]; then [[ ! -e server/src/$file ]]; else printf '%s  %s\n' "$sum" "server/src/$file" | sha256sum -c --status; fi
  done < "$rel/host-hashes"
}
baseline() {
  local role=$1 name prev tag
  name=$(container "$role"); tag=$(image "$role"); prev=$(awk -v n="$name" '$1==n {print $2}' "$rel/parents")
  [[ $prev =~ ^sha256:[a-f0-9]{64}$ && $(docker inspect -f '{{.Image}}' "$name") == "$prev" && $(docker image inspect -f '{{.Id}}' "$tag") == "$prev" ]]
  check_env "$role"
}
ready() {
  local url=$1; for ((i=0;i<45;i++)); do if curl -fsS --max-time 4 "$url" >/dev/null 2>&1; then return 0; fi; sleep 1; done
  echo "Readiness failed: $url" >&2; return 1
}
url() { case $1 in monitor) echo http://127.0.0.1:8126/healthz;; api) echo http://127.0.0.1:8124/api/health;; gateway) echo http://127.0.0.1:8130/health;; esac; }
check_host; check_env web
for r in "${roles[@]}"; do baseline "$r"; done
for r in "${public[@]}"; do if [[ -n $suffix ]]; then next=${r%-green}; else next=$r-green; fi; check_env "$r" "$next"; done
fomo=$(docker inspect -f '{{.Id}} {{.State.StartedAt}}' signal_scan-fomo-prod-1)
[[ $(docker inspect -f '{{.State.Running}}' signal_scan-fomo-prod-1) == true ]]; systemctl is-active --quiet fomo-evm-wallet-watch.service
mkdir -m 0700 "$rel/source" "$rel/database"
# SQLite online backups: keep WAL-consistent snapshots on the host, never restore over new live rows automatically.
timeout 150 python3 - "$rel/database" <<'PY'
import pathlib,sqlite3,sys
paths=['/var/lib/docker/volumes/signal-scan-market-data/_data/market.db','/root/signal_scan/data/signal_scan.db','/root/signal-scan-monitor/data/monitor.sqlite3']
for path in map(pathlib.Path,paths):
    src=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True); dst=sqlite3.connect(pathlib.Path(sys.argv[1])/path.name)
    try:
        src.execute('BEGIN'); src.execute('SELECT count(*) FROM sqlite_schema').fetchone(); src.backup(dst,pages=512,sleep=.05)
        assert dst.execute('PRAGMA quick_check(1)').fetchone()==('ok',),path.name
        print('SQLite backup verified:',path.name,flush=True)
    finally: dst.close(); src.close()
PY
while read -r sum f; do if [[ $sum != absent ]]; then (cd server/src && cp --parents -p "$f" "$rel/source/"); fi; done < "$rel/host-hashes"
for r in "${roles[@]}"; do
  tag=$(image "$r"); prev=$(docker inspect -f '{{.Image}}' "$(container "$r")"); printf '%s\n' "$prev" > "$rel/$r.previous"; docker image tag "$prev" "$tag:$stamp-before"
done
printf 'Rollback images and SQLite backups ready: %s\n' "$rel"
build_one() {
  local r=$1 folder=$1 tag tests=(); tag=$(image "$r"); [[ $r != public-* ]] || folder=public
  printf 'FROM %s\nWORKDIR /app\nCOPY src/ ./src/\nRUN npm run build\n' "$tag:$stamp-before" | docker buildx build --builder default --pull=false --network none --load -t "$tag:$stamp" -f - "$rel/$folder" > "$rel/$r.build" 2>&1 || { tail -35 "$rel/$r.build" >&2; return 1; }
  docker image inspect -f '{{.Id}}' "$tag:$stamp" > "$rel/$r.candidate"
  case $r in gateway) tests=(metric-poll-cache setup-pass-cap t100-telegram native-cadence);; api) tests=(shared-alert-feed);; monitor) tests=(monitor-alerts telegram);; esac
  if ((${#tests[@]})); then
    local files=(); for t in "${tests[@]}"; do files+=("test/$t.test.ts"); done
    docker run --rm --network none --mount "type=bind,src=$rel/server/test,dst=/app/test,readonly" "$tag:$stamp" node --import tsx --test --test-reporter=tap --test-concurrency=2 "${files[@]}" > "$rel/$r.tests" 2>&1 || { grep -B5 -A18 -e '^not ok' -e ERR_MODULE_NOT_FOUND "$rel/$r.tests" >&2 || :; return 1; }
    grep -E '^# (tests|pass|fail|skipped) ' "$rel/$r.tests"
  fi
  printf 'Candidate %s: %s\n' "$r" "$(<"$rel/$r.candidate")"
}
for r in "${roles[@]}"; do build_one "$r"; done
for r in "${roles[@]}"; do baseline "$r"; done
check_host
# Readers first; public traffic uses its own readiness, websocket, edge and rollback gates.
# Run that cutover last so a failed public rollout self-reverts before restoring the three core roles.
restore_core() {
  local status=$1 failed=0; trap - ERR INT TERM HUP; set +e
  if [[ -f $rel/source-promoting ]]; then
    while read -r sum f; do
      if [[ $sum != absent ]]; then cp -p "$rel/source/$f" "server/src/$f" || failed=1
      elif [[ -f server/src/$f ]] && cmp -s "server/src/$f" "$rel/gateway/src/$f"; then unlink "server/src/$f" || failed=1; fi
    done < "$rel/host-hashes"
  fi
  for r in gateway api monitor; do
    [[ -f $rel/$r.promoting ]] || continue
    docker image tag "$(<"$rel/$r.previous")" "$(image "$r")" && compose "$r" up -d --no-build --no-deps --force-recreate "$r" && ready "$(url "$r")" || failed=1
  done
  printf 'Core rollback finished: errors=%s, retained %s\n' "$failed" "$rel" >&2; exit "$status"
}
trap 'restore_core $?' ERR; trap 'restore_core 130' INT; trap 'restore_core 143' TERM; trap 'restore_core 129' HUP
for r in monitor api gateway; do
  baseline "$r"; touch "$rel/$r.promoting"; docker image tag "$(<"$rel/$r.candidate")" "$(image "$r")"
  compose "$r" up -d --no-build --no-deps --force-recreate "$r"
  ready "$(url "$r")"; check_env "$r"; [[ $(docker inspect -f '{{.Image}}' "$(container "$r")") == "$(<"$rel/$r.candidate")" ]]
  printf 'Activated %s: HTTP 200\n' "$r"
done
check_host; touch "$rel/source-promoting"; cp -a "$rel/gateway/src/." server/src/
[[ $(docker inspect -f '{{.Id}} {{.State.StartedAt}}' signal_scan-fomo-prod-1) == "$fomo" ]]
PUBLIC_API_PINNED_IMAGES="$rel" bash "$rel/public-api.sh"
trap - ERR INT TERM HUP
printf 'Deployment complete. Rollback sources, pinned images and DB snapshots: %s\n' "$rel"
