#!/usr/bin/env bash
# Invoked by evm-fw-alchemy-deploy inside instance A. Stage before changing the live source or environment.
set -euo pipefail
umask 077
[[ $(pwd -P) == /root/signal_scan ]]
backup=$1; shift
release=$backup/release
envfile=/root/signal-scan-gateway/gateway.env
compose=(docker compose)
if [[ -f /root/signal-scan-monitor/monitor.env ]]; then compose+=(--env-file /root/signal-scan-monitor/monitor.env); fi
compose+=(-f docker-compose.gateway.yml)
curl -fsS --max-time 4 http://127.0.0.1:8131/health >/dev/null
curl -fsS --max-time 4 http://127.0.0.1:8130/health >/dev/null
old_image=$(docker inspect -f '{{.Image}}' signal_scan-gateway-1)
tag=$(docker inspect -f '{{.Config.Image}}' signal_scan-gateway-1)
docker image tag "$old_image" "signal_scan-gateway:$(basename "$backup")"
printf '%s\n' "$old_image" > "$backup/previous-image"
cp -p "$envfile" "$backup/gateway.env"
mkdir -p "$backup/source"
for f in "$@"; do
  [[ $f == server/src/*.ts && -f "$release/$f" ]]
  if [[ -f $f ]]; then cp --parents -p "$f" "$backup/source"; fi
done
runtime=0
rollback() {
  trap - ERR
  printf 'Rolling back gateway; release backup: %s\n' "$backup" >&2
  for f in "$@"; do
    if [[ -f $backup/source/$f ]]; then cp -p "$backup/source/$f" "$f"; else rm -f -- "$f"; fi
  done
  docker image tag "$old_image" "$tag"
  if (( runtime )); then
    install -m 0600 "$backup/gateway.env" "$envfile"
    "${compose[@]}" up -d --no-deps --no-build --force-recreate gateway
  fi
  exit 1
}
trap 'rollback "$@"' ERR
for f in "$@"; do install -D -m 0644 "$release/$f" "$f"; done
"${compose[@]}" build gateway
runtime=1
python3 "$release/deploy/set_evm_fw_alchemy_env.py"
"${compose[@]}" config --format json | python3 -c 'import json,sys; e=json.load(sys.stdin)["services"]["gateway"]["environment"]; sys.exit(any(k in e for k in ("AUTH_DISABLED","VITE_AUTH_DISABLED")))'
"${compose[@]}" up -d --no-deps --no-build --force-recreate gateway
for ((i=0; i<30; i++)); do
  if curl -fsS --max-time 3 http://127.0.0.1:8130/health >/dev/null 2>&1; then
    printf 'Gateway ready; rollback assets: %s\n' "$backup"
    exit 0
  fi
  sleep 2
done
rollback "$@"
