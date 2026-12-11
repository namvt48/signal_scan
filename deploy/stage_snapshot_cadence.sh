#!/usr/bin/env bash
set -euo pipefail
host=$1; stage=$(realpath "$2")
ssh_args=(-o BatchMode=yes -o ConnectTimeout=10)
for role in gateway api monitor public; do
  [[ -d $stage/$role/src && -n $(find "$stage/$role/src" -type f -name '*.ts' -print -quit) ]]
  [[ -z $(find "$stage/$role/src" ! -type d ! \( -type f -name '*.ts' \) -print -quit) ]]
done
[[ -f $stage/gateway-verify/native-cadence.test.ts && ! -L $stage/gateway-verify/native-cadence.test.ts ]]
while IFS= read -r f; do grep -Fxq -- "$f" "$stage/files" || { echo "Unpinned host source: $f" >&2; exit 1; }; done < <(cd "$stage/gateway/src" && find . -type f -printf '%P\n')
# Pin the live baselines inspected when these role-specific overlays were made.
awk '/^signal_scan/{container=$0} /^\/app sha256:/{print container, $2}' "$stage/active-checksums" > "$stage/parents"
[[ $(wc -l < "$stage/parents") == 6 ]]
while IFS= read -r f; do
  if [[ -f $stage/host/src/$f ]]; then sha256sum "$stage/host/src/$f" | cut -d' ' -f1 | tr '\n' ' '; else printf 'absent '; fi
  printf '%s\n' "$f"
done < "$stage/files" > "$stage/host-hashes"
remote=$(ssh "${ssh_args[@]}" "$host" 'set -eu; cd /root/signal_scan; test -d deploy-backups; umask 077; mktemp -d /root/signal_scan/deploy-backups/snapshot-cadence-XXXXXXXX')
[[ $remote =~ ^/root/signal_scan/deploy-backups/snapshot-cadence-[A-Za-z0-9]{8}$ ]]
printf 'Release directory: %s\n' "$remote"
from=(rsync -az -e "ssh ${ssh_args[*]}")
(cd "$stage" && "${from[@]}" -R gateway/src api/src monitor/src public/src parents host-hashes "$host:$remote/")
"${from[@]}" deploy/apply_snapshot_cadence.sh deploy/bluegreen/public-api.sh "$host:$remote/"
"${from[@]}" -R server/test/{auth-testkit.ts,metric-poll-cache.test.ts,setup-pass-cap.test.ts,t100-telegram.test.ts,shared-alert-feed.test.ts,monitor-alerts.test.ts,telegram.test.ts} "$host:$remote/"
"${from[@]}" "$stage/gateway-verify/native-cadence.test.ts" "$host:$remote/server/test/"
ssh "${ssh_args[@]}" "$host" bash "$remote/apply_snapshot_cadence.sh" "$remote"
