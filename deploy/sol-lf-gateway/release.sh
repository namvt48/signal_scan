#!/usr/bin/env bash
# Parent Make target stages this directory under deploy-backups/<release>/gateway.
# Invoke prepare, apply, verify. For rollback, stop the new sol-lf worker first;
# roll back only the gateway code/image, never rewind a live shared DB/cache.
set -Eeuo pipefail
umask 077
fail() { echo "$*" >&2; exit 1; }
root=/root/signal_scan
pkg=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ $(pwd -P) == "$root" && ${INSTANCE:-} == a && ${COMPOSE_PROJECT_NAME:-} == signal_scan ]] || fail 'Run via instance A Make target'
[[ $pkg =~ ^/root/signal_scan/deploy-backups/[a-zA-Z0-9._-]+/gateway$ ]] || fail 'Expected fresh deploy-backups/<release>/gateway staging directory'
state=$pkg/state
base=sha256:a9226e8e4256d760f618246dc9310273b6befe316f87fd09961b7e0b2bb13f06
name=signal_scan-gateway-1
image=signal_scan-gateway
release_id=$(basename "$(dirname "$pkg")")
oldtag=$image:lf-before-$release_id
tag=$image:lf-cutover-$release_id
market=/var/lib/docker/volumes/signal-scan-market-data/_data
bridge=signal_scan-fomo-prod-1
files=(src/db.ts src/ingest.ts src/poller.ts src/setup-cache.ts src/setup-cadence.ts src/market-data-migration.ts src/gateway/main.ts src/gateway/nansen.ts)
exec 9>deploy-backups/.sol-lf-gateway.lock
flock -n 9 || fail 'Another gateway LF release is active'
compose() { docker compose -p signal_scan --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml "$@"; }
identity() { docker inspect -f '{{.Id}}:{{.State.StartedAt}}:{{.State.Running}}' "$1"; }
health() { timeout 70 bash -c 'until curl -fsS --max-time 4 http://127.0.0.1:8130/health >/dev/null 2>&1; do sleep 1; done'; }
checksums() { (cd "$1" && sha256sum --quiet -c "$pkg/$2.sha256"); }
patch_tree() { (cd "$1" && patch --forward --batch --fuzz=0 --no-backup-if-mismatch -p1 < "$pkg/gateway.patch"); }
worker_stopped() {
  local ids
  ids=$(docker ps -q --filter label=com.docker.compose.project=signal_scan --filter label=com.docker.compose.service=sol-lf)
  [[ -z $ids ]] || fail 'Stop the sol-lf worker before changing gateway owner'
}
preflight() {
  [[ $(identity "$bridge") == *:true ]] || fail 'A bridge stopped'
  [[ $(docker inspect -f '{{.State.Running}}' "$name") == true ]]
  [[ $(compose config --hash gateway) == "gateway $(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$name")" ]] || fail 'Compose drift'
  [[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/market-data"}}{{.Source}}:{{.RW}}{{end}}{{end}}' "$name") == "$market:true" ]]
  compose config --format json | python3 -c '
import json,subprocess,sys
inspect=lambda *args:json.loads(subprocess.check_output(["docker",*args]))[0]
env=lambda c:dict(pair.split("=",1) for pair in c["Config"]["Env"])
live=inspect("inspect","signal_scan-gateway-1"); plan=env(inspect("image","inspect",live["Image"]))|json.load(sys.stdin)["services"]["gateway"]["environment"]
if env(live)!=plan or {"AUTH_DISABLED","VITE_AUTH_DISABLED"}&plan.keys():sys.exit("Effective env drift or auth bypass")
if plan.get("DB_PATH")!="/market-data/market.db" or any(plan.get(k) for k in ("SETUP_CACHE_FILE","MARKET_LEGACY_A_CACHE_PATH","MARKET_LEGACY_B_CACHE_PATH","MARKET_LEGACY_B_DB_PATH")):sys.exit("Unexpected owner DB/cache topology")'
}
baseline() {
  preflight
  [[ $(docker inspect -f '{{.Image}}' "$name") == "$base" && $(docker image inspect -f '{{.Id}}' "$image") == "$base" ]] || fail 'Pinned gateway image drift'
  checksums server host
}
behavior() {
  docker run --rm --network none --read-only --tmpfs /tmp --workdir /app -i --entrypoint node "$1" --input-type=module < "$pkg/decision.mjs"
}
prepare() {
  baseline; worker_stopped; health
  mkdir "$state"; mkdir "$state/ctx" "$state/before" "$state/host"
  identity "$name" > "$state/original.container"; identity "$bridge" > "$state/bridge"
  docker image tag "$base" "$oldtag"
  local f js
  for f in "${files[@]}"; do
    mkdir -p "$state/ctx/${f%/*}"
    docker cp "$name:/app/$f" "$state/ctx/$f"
    (cd server && cp --parents -p "$f" "$state/before/" && cp --parents -p "$f" "$state/host/")
  done
  checksums "$state/ctx" image; checksums "$state/before" host
  patch_tree "$state/ctx"; patch_tree "$state/host"
  checksums "$state/ctx" candidate; checksums "$state/host" host-candidate
  { printf 'FROM %s AS compile\nWORKDIR /app\nCOPY src/ ./src/\nRUN npm run build\nFROM %s\nWORKDIR /app\nCOPY src/ ./src/\n' "$oldtag" "$oldtag"
    for f in "${files[@]}"; do js=dist/${f#src/}; js=${js%.ts}.js; printf 'COPY --from=compile /app/%s /app/%s\n' "$js" "$js"; done
  } > "$state/ctx/Dockerfile"
  docker buildx build --builder default --pull=false --network none --load --tag "$tag" "$state/ctx"
  docker image inspect -f '{{.Id}}' "$tag" > "$state/candidate.image"
  behavior "$(<"$state/candidate.image")" | tee "$state/decision.before.log"
  touch "$state/prepared"
  printf 'Gateway candidate prepared: %s (rollback %s); no active container changed\n' "$tag" "$oldtag"
}
market_check() { python3 "$pkg/market.py" "$1" "$market" "$state" "$root/data/nansen-cache.json"; }
verify() {
  preflight; health
  [[ $(docker inspect -f '{{.Image}}' "$name") == "$(<"$state/candidate.image")" ]]
  [[ $(identity "$bridge") == "$(<"$state/bridge")" ]] || fail 'Bridge identity changed'
  checksums server host-candidate
  behavior "$(docker inspect -f '{{.Image}}' "$name")" | tee "$state/decision.live-image.log"
  market_check verify | tee "$state/market.verify.log"
}
rollback() {
  worker_stopped
  [[ -f $state/promoting ]] || fail 'No promotion started'
  local f current
  current=$(docker image inspect -f '{{.Id}}' "$image")
  [[ $current == "$base" || $current == "$(<"$state/candidate.image")" ]] || fail 'Another image is active; not rolling it back'
  checksums "$state/before" host
  for f in "${files[@]}"; do
    cmp -s "server/$f" "$state/before/$f" || cmp -s "server/$f" "$state/host/$f" || fail "Concurrent source change: $f"
  done
  for f in "${files[@]}"; do cp -p "$state/before/$f" "server/$f"; done
  docker image tag "$base" "$image"; compose up -d --no-build --pull never --no-deps gateway; health
  [[ $(docker inspect -f '{{.Image}}' "$name") == "$base" ]]; checksums server host
  touch "$state/rolled-back"
  echo 'Restored prior gateway. Additive DB/cache data retained; do not restore snapshot over ongoing writes.'
}
apply() {
  [[ -f $state/prepared && ! -e $state/promoting ]] || fail 'Expected prepared, unpromoted candidate'
  baseline; worker_stopped
  [[ $(identity "$name") == "$(<"$state/original.container")" && $(identity "$bridge") == "$(<"$state/bridge")" ]]
  checksums "$state/host" host-candidate
  market_check backup | tee "$state/market.backup.log"
  baseline; worker_stopped
  touch "$state/promoting"
  trap 'rc=$?; trap - EXIT; if ((rc)); then (set -e; rollback); fi; exit "$rc"' EXIT
  local f
  for f in "${files[@]}"; do install -m 0644 "$state/host/$f" "server/$f"; done
  docker image tag "$(<"$state/candidate.image")" "$image"
  compose up -d --no-build --pull never --no-deps --force-recreate gateway
  verify
  touch "$state/applied"; trap - EXIT
}
case ${1:-} in prepare) prepare;; apply) apply;; verify) verify;; rollback) rollback;; *) fail 'Expected prepare|apply|verify|rollback';; esac
