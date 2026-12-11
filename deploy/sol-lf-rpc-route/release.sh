#!/usr/bin/env bash
# Build on the actual A gateway image; only the reviewed TS modules and their JS enter the final image.
set -euo pipefail
umask 077
root=/root/signal_scan
pkg=$(cd "$(dirname "$0")" && pwd -P)
[[ $PWD == "$root" && ${INSTANCE:-} == a && $pkg =~ ^/root/signal_scan/deploy-backups/(sol-lf-[0-9]{8}T[0-9]{6}Z)/rpc-route$ ]]
r=${BASH_REMATCH[1],,}; state=$pkg/state; gw=signal_scan-gateway-1; old=signal_scan-gateway:before-rpc-$r; new=signal_scan-gateway:rpc-$r
base=sha256:06a1b12cda3440cafc3ddc5e3ae3f45b7995ce2b8d8ffbf01467e143c134a29b
compose=(docker compose -p signal_scan --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml)
exec 9>deploy-backups/.sol-lf-gateway.lock
flock -n 9
preflight() {
  [[ $(docker inspect -f '{{.State.Running}}' signal_scan-fomo-prod-1) == true && $(docker inspect -f '{{.Image}}' "$gw") == "$base" && $(docker image inspect -f '{{.Id}}' signal_scan-gateway) == "$base" ]]
  [[ $("${compose[@]}" config --hash gateway) == "gateway $(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$gw")" ]]
  "${compose[@]}" config --format json | python3 -c 'import json,subprocess,sys; conf=json.load(sys.stdin)["services"]["gateway"]["environment"]; env=lambda obj:dict(x.split("=",1) for x in obj["Config"]["Env"]); get=lambda *a:json.loads(subprocess.check_output(["docker",*a]))[0]; live=get("inspect","signal_scan-gateway-1"); expected=env(get("image","inspect",live["Image"]))|conf; assert expected==env(live) and not {"AUTH_DISABLED","VITE_AUTH_DISABLED"}.intersection(expected)'
}
mapfile -t files < <(awk '$1=="+++" && $2 ~ /^b\/src\/[A-Za-z0-9\/_-]+\.ts$/ {print substr($2,3)}' "$pkg/gateway.patch" | sort -u)
(( ${#files[@]} >= 2 )); [[ $(grep -c '^+++ ' "$pkg/gateway.patch") == ${#files[@]} ]]
case ${1:-} in
stage)
  preflight; mkdir "$state"; mkdir "$state"/{ctx,host,before}; : > "$state/new-files"; : > "$state/host.sha256"
  for f in "${files[@]}"; do
    mkdir -p "$state/ctx/${f%/*}" "$state/host/${f%/*}" "$state/before/${f%/*}"
    if docker exec "$gw" test -f "/app/$f"; then
      docker cp "$gw:/app/$f" "$state/ctx/$f"; cp -p "server/$f" "$state/before/$f"; cp -p "server/$f" "$state/host/$f"; sha256sum "server/$f" >> "$state/host.sha256"
    else test ! -e "server/$f"; printf '%s\n' "$f" >> "$state/new-files"; fi
  done
  for tree in ctx host; do (cd "$state/$tree" && patch -p1 --fuzz=0 --forward --batch --no-backup-if-mismatch < "$pkg/gateway.patch"); done
  docker image tag "$base" "$old"
  { printf 'FROM %s AS build\nWORKDIR /app\nCOPY src/ /app/src/\nRUN ./node_modules/.bin/tsc --outDir /lf-dist\nFROM %s\nCOPY src/ /app/src/\n' "$old" "$old"; for f in "${files[@]}"; do j=${f#src/}; j=${j%.ts}.js; printf 'COPY --from=build /lf-dist/%s /app/dist/%s\n' "$j" "$j"; done; } > "$state/ctx/Dockerfile"
  docker build --network none --pull=false -t "$new" "$state/ctx"; docker image inspect -f '{{.Id}}' "$new" > "$state/candidate"; docker inspect -f '{{.Id}}' "$gw" > "$state/original"
  ;;
apply)
  preflight; test -s "$state/candidate"; [[ $(docker inspect -f '{{.Id}}' "$gw") == "$(cat "$state/original")" && $(docker image inspect -f '{{.Id}}' "$new") == "$(cat "$state/candidate")" ]]; sha256sum --quiet -c "$state/host.sha256"
  while read -r f; do test ! -e "server/$f"; done < "$state/new-files"
  docker image tag "$new" signal_scan-gateway
  rollback() { docker image tag "$base" signal_scan-gateway; "${compose[@]}" up -d --no-build --pull never --no-deps gateway; }
  trap 'rc=$?; if ((rc)); then rollback; fi' EXIT
  "${compose[@]}" up -d --no-build --pull never --no-deps gateway
  timeout 90 sh -c 'until curl -fsS --max-time 2 http://127.0.0.1:8130/health >/dev/null 2>&1; do sleep 2; done'
  [[ $(docker inspect -f '{{.Image}}' "$gw") == "$(cat "$state/candidate")" ]]; sha256sum --quiet -c "$state/host.sha256"
  for f in "${files[@]}"; do install -D -m 0644 "$state/host/$f" "server/$f"; done
  trap - EXIT; echo 'A gateway active; host build sources updated; prior image retained.'
  ;;
*) exit 2;;
esac
