#!/usr/bin/env bash
set -Eeuo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 candidate-Caddyfile candidate-monitor.caddy" >&2
  exit 2
fi
candidate_caddy=$1
candidate_monitor=$2
root=/root/signal_scan
caddyfile=/etc/caddy/Caddyfile
monitor=/etc/caddy/monitor.caddy
active_file=$root/deploy/bluegreen/public-api-active

[[ -s "$candidate_caddy" && -s "$candidate_monitor" && -s "$active_file" ]] || {
  echo 'candidate configs or active slot marker are missing' >&2
  exit 1
}

exec 9>/run/lock/signal-scan-public-api-deploy.lock
flock -n 9 || { echo 'another edge or public API deployment is running' >&2; exit 1; }

active=$(<"$active_file")
case "$active" in
  blue) expected_port=3010 ;;
  green) expected_port=3011 ;;
  *) echo "invalid active slot: $active" >&2; exit 1 ;;
esac

configured_port=$(awk '
  /# BEGIN signal-scan public API blue-green/ { managed=1; next }
  /# END signal-scan public API blue-green/ { managed=0; next }
  managed && /reverse_proxy 127\.0\.0\.1:301[01]/ {
    line=$0
    sub(/^.*reverse_proxy 127\.0\.0\.1:/, "", line)
    sub(/[^0-9].*$/, "", line)
    port=line
    matches++
  }
  END { if (matches != 1) exit 1; print port }
' "$caddyfile") || { echo 'cannot resolve current Public API route' >&2; exit 1; }
[[ "$configured_port" == "$expected_port" ]] || {
  echo "active marker ($active) disagrees with Caddy route (port $configured_port)" >&2
  exit 1
}
curl -fsS --max-time 20 "http://127.0.0.1:$expected_port/readyz" >/dev/null
curl -fsS --max-time 10 http://127.0.0.1:8126/healthz >/dev/null

backup=$(mktemp -d /etc/caddy/ip-edge-backup.XXXXXX)
cp -p "$caddyfile" "$backup/Caddyfile"
cp -p "$monitor" "$backup/monitor.caddy"
awk -v port="$expected_port" '
  /# BEGIN signal-scan public API blue-green/ { managed=1 }
  managed && /reverse_proxy 127\.0\.0\.1:301[01]/ {
    sub(/127\.0\.0\.1:301[01]/, "127.0.0.1:" port)
    matches++
  }
  /# END signal-scan public API blue-green/ { managed=0 }
  { print }
  END { if (matches != 1) exit 1 }
' "$candidate_caddy" > "$backup/candidate"

installed=0
cleanup() {
  status=$?
  trap - EXIT
  if (( status != 0 && installed )); then
    cp -p "$backup/Caddyfile" "$caddyfile"
    cp -p "$backup/monitor.caddy" "$monitor"
    if ! systemctl reload caddy; then
      echo 'CRITICAL: Caddy rollback reload failed' >&2
    fi
  fi
  rm -f "$candidate_caddy" "$candidate_monitor" "$backup/candidate"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

installed=1
install -m 0644 "$backup/candidate" "$caddyfile"
install -m 0644 "$candidate_monitor" "$monitor"
caddy validate --config "$caddyfile" --adapter caddyfile
systemctl reload caddy
curl -fsS --retry 3 --retry-delay 1 --retry-connrefused --max-time 20 http://127.0.0.1:18080/readyz
curl -fsS --max-time 10 http://127.0.0.1:8443/healthz
printf '\nIP edge deployed; active=%s; backup=%s\n' "$active" "$backup"
