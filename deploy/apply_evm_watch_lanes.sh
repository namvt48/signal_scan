#!/usr/bin/env bash
# Isolated instance-A watcher release. No state-directory writes, copies of secrets, or replay/reset commands.
set -euo pipefail
umask 077
[[ $(pwd -P) == /opt/fomo-wallet-watch ]]
backup=$1; shift
release=$backup/release
unit=fomo-evm-wallet-watch.service
unit_file=/etc/systemd/system/$unit
python=/opt/wallet-watch/venv/bin/python
heartbeat=/root/signal-scan-monitor/heartbeats/fomo-evm-wallet
systemctl is-active --quiet "$unit"
curl -fsS --max-time 4 http://127.0.0.1:8124/api/health >/dev/null
curl -fsS --max-time 4 http://127.0.0.1:8131/health >/dev/null
test -s data/evm_watch_journal.sqlite3
cp -p "$unit_file" "$backup/previous-unit"
mkdir "$backup/source"
for f in "$@"; do
  [[ $f == watchers/evm/*.py && -f "$release/$f" ]]
  "$python" -m py_compile "$release/$f"
  if [[ -f $f ]]; then cp --parents -p "$f" "$backup/source"; fi
done
rollback() {
  trap - ERR
  printf 'Restoring watcher source/unit; journal untouched. Backup: %s\n' "$backup" >&2
  for f in "$@"; do
    if [[ -f $backup/source/$f ]]; then cp -p "$backup/source/$f" "$f"; else rm -f -- "$f"; fi
  done
  install -m 0644 "$backup/previous-unit" "$unit_file"
  systemctl daemon-reload
  systemctl restart "$unit"
  exit 1
}
trap 'rollback "$@"' ERR
for f in "$@"; do install -m 0644 "$release/$f" "$f"; done
install -m 0644 "$release/deploy/$unit" "$unit_file"
"$python" -c 'from watchers.evm import feed, journal, lanes, rpc'
systemctl daemon-reload
started=$(date +%s)
systemctl restart "$unit"
for ((i=0; i<45; i++)); do
  pid=$(systemctl show "$unit" -p MainPID --value)
  if [[ $pid != 0 && -f $heartbeat ]] && (( $(stat -c %Y "$heartbeat") > started )) &&
     systemctl is-active --quiet "$unit" && journalctl -q -u "$unit" "_PID=$pid" -g 'evm_watcher_progress' -n 1 -o cat | grep -q 'evm_watcher_progress'; then
    printf 'Watcher active pid=%s; new heartbeat and progress event. Rollback assets: %s\n' "$pid" "$backup"
    exit 0
  fi
  sleep 2
done
rollback "$@"
