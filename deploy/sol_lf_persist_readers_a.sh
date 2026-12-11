#!/usr/bin/env bash
# Only change a host build input when it matches the exact parent of the promoted image.
set -euo pipefail
umask 077
release=$1
[[ $PWD == /root/signal_scan && $release =~ ^sol-lf-[0-9]{8}T[0-9]{6}Z$ ]]
stage=$PWD/deploy-backups/$release/consumers
exec 9>/run/lock/signal-scan-public-api-deploy.lock
flock -n 9
work=$(mktemp -d "$stage/persist.XXXXXX")
files=(signals.ts public-api-contract.ts public-export.ts periodic-scan.ts)
services=(signal_scan-api-1 signal_scan_public_api-public-api-export-main-green-1)
parents=(sha256:8a7523e0334cd80cb91aead22e7d9b3613c747613fc2d0f9c955d3313e5f85a0 sha256:96bba0d0b0f0d4e5bc29583e76532b11c9a5e886b368d2081aa5eccc90af9cb5)
ids=(api public-api-export-main-green)
mkdir "$work/before" "$work/after"
for f in "${files[@]}"; do
  cp -p "server/src/$f" "$work/before/$f"
  for i in 0 1; do
    c=${services[$i]}; expected=$(cat "$stage/${ids[$i]}.iid"); [[ $(docker inspect -f '{{.Image}}' "$c") == "$expected" ]]
    docker cp "$c:/app/src/$f" "$work/after/$f"
    if cmp -s "$work/after/$f" "$work/before/$f"; then break; fi
    if docker run --rm --network none --read-only --entrypoint cat "${parents[$i]}" "/app/src/$f" | cmp -s - "$work/before/$f"; then break; fi
    [[ $i != 1 ]] || { echo "Unreviewed host source $f; keep running guarded readers" >&2; exit 1; }
  done
done
for f in "${files[@]}"; do cmp -s "server/src/$f" "$work/before/$f"; done
for f in "${files[@]}"; do install -m 0644 "$work/after/$f" "server/src/$f"; cmp -s "$work/after/$f" "server/src/$f"; done
printf 'Guarded reader sources persisted for future builds; rollback sources: %s/before\n' "$work"
