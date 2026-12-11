#!/usr/bin/env bash
set -euo pipefail
umask 077
fail() { printf 'LF consumers: %s\n' "$*" >&2; exit 1; }
root=/root/signal_scan
dir=$(cd "$(dirname "$0")" && pwd -P)
[[ $(pwd -P) == "$root" && ${INSTANCE:-} == a && ${COMPOSE_PROJECT_NAME:-} == signal_scan ]] || fail 'requires owner Makefile INSTANCE=a'
[[ $dir =~ ^/root/signal_scan/deploy-backups/(sol-lf-[0-9]{8}T[0-9]{6}Z)/consumers$ ]] || fail 'unexpected release path'
release=${BASH_REMATCH[1],,}
mode=${1:-}; [[ $mode == stage || $mode == apply || $mode == rollback ]] || fail 'expected stage, apply or rollback'
exec 9>/run/lock/signal-scan-public-api-deploy.lock
flock -n 9 || fail 'another exporter deployment holds the lock'
[[ $(cat deploy/bluegreen/public-api-active) == green ]] || fail 'public slot changed; re-review pins'
port=$(sed -n '/# BEGIN signal-scan public API blue-green/,/# END signal-scan public API blue-green/p' /etc/caddy/Caddyfile |
  sed -nE 's/.*reverse_proxy 127\.0\.0\.1:([0-9]+).*/\1/p')
[[ $port == 3011 ]] || fail 'Caddy route disagrees with active slot'
[[ $(docker inspect -f '{{.Image}}' signal_scan_public_api-public-api-green-1) == sha256:daf05a3aad8ae4534813614c65baa4692b936442440365208e49fbdc29769e7c ]] || fail 'public router changed; re-review upstreams'
export PUBLIC_API_A_DATA_DIR=$root/data PUBLIC_API_FOMO_DATA_DIR=$root/data
services=(api public-api-export-main-green public-api-export-fomo-green)
bases=(8a7523e0334cd80cb91aead22e7d9b3613c747613fc2d0f9c955d3313e5f85a0 96bba0d0b0f0d4e5bc29583e76532b11c9a5e886b368d2081aa5eccc90af9cb5 88babb6fda94620379c39b617aeebb434359d7dcd38096f6a5da927f360d1f9a)
projects=(signal_scan signal_scan_public_api signal_scan_public_api)
hashes=(9a3cef4fcd29f0da09eefc86f2ab7d98a29db78a93d96da668534c6cff5fa629 b99eff7fd90dd5830445b5d6d6ad42469145179a933e75ce956d2fdf63cdc625 3e5d6fb32832dbd02b1d523575e3741d6db61dec749442be99aa82526f20f923)
select_service() {
  service=${services[$1]}; base=sha256:${bases[$1]}; project=${projects[$1]}
  container=$project-$service-1; tag=$project-$service; candidate=$tag:$release
  compose=(docker compose -p "$project")
  if [[ $service == api ]]; then compose+=(--env-file .env --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.yml)
  else compose+=(-f docker-compose.public-api.yml); fi
}
preflight() {
  local i=$1 actual configured
  select_service "$i"
  configured=$("${compose[@]}" config --hash "$service")
  [[ $configured == "$service ${hashes[$i]}" ]] || fail "$service effective Compose config drift"
  [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$container") == "${hashes[$i]}" ]] || fail "$service live config drift"
  [[ $(docker inspect -f '{{.Config.Image}}' "$container") == "$tag" ]] || fail "$service unexpected image name"
  docker exec "$container" node -e "if (['AUTH_DISABLED','VITE_AUTH_DISABLED'].some(k=>k in process.env)) process.exit(1)" || fail "$service has unexpected auth bypass configuration"
  actual=$(docker inspect -f '{{.Image}}' "$container")
  if [[ $mode == stage ]]; then
    [[ $actual == "$base" && $(docker image inspect -f '{{.Id}}' "$tag") == "$base" ]] || fail "$service running base or current tag drift"
  else
    target=$(cat "$dir/$service.iid"); [[ $target =~ ^sha256:[0-9a-f]{64}$ && $(docker image inspect -f '{{.Id}}' "$candidate") == "$target" ]] || fail "$service missing staged candidate"
    [[ $actual == "$base" || $actual == "$target" ]] || fail "$service not a reviewed image"
    local tag_id; tag_id=$(docker image inspect -f '{{.Id}}' "$tag"); [[ $tag_id == "$base" || $tag_id == "$target" ]] || fail "$service unrelated current tag"
  fi
}
for i in 0 1 2; do preflight "$i"; done
if [[ $mode == stage ]]; then
  for i in 0 1 2; do
    select_service "$i"; pinned=$tag:lf-base-${bases[$i]:0:16}
    docker image tag "$base" "$pinned"
    signals_sha=58d9c819ea869628cd8f65dc6edd3e7bc131352d6d36b67aacb4fbe8208b83d0
    if [[ $service == api ]]; then signals_sha=979d3c062e733a98463fcea460bfcb9de5df7d260190d690384ceaa4625b484e; fi
    docker build --network=none --pull=false --build-arg "BASE=$pinned" --build-arg "SIGNALS_SHA=$signals_sha" --iidfile "$dir/$service.iid.tmp" -t "$candidate" "$dir"
    mv -T "$dir/$service.iid.tmp" "$dir/$service.iid"
  done
  echo 'Three isolated image candidates tested; no services restarted.'; exit
fi
# No unguarded readers may be restored after publication. Stop the worker first.
[[ -z $(docker ps -q --filter label=com.docker.compose.project=signal_scan --filter label=com.docker.compose.service=sol-lf) ]] || fail 'stop the LF publisher before switching readers'
docker exec -i signal_scan-api-1 node - "$mode" <<'NODE'
const db = new (require('better-sqlite3'))('/market-data/market.db', {readonly:true, fileMustExist:true});
const ready = db.prepare("SELECT value FROM settings WHERE key='solLfCacheReadyV1'").pluck().get();
if (process.argv[2] === 'apply' && ready !== '1') throw Error('gateway migration is not ready');
if (db.pragma('table_info(token_state)').some(c => c.name === 'sol_lf_json')) {
  if (db.prepare("SELECT 1 FROM token_state WHERE chain='sol' AND sol_lf_json IS NOT NULL LIMIT 1").get()) throw Error('partial LF already published; keep guarded readers');
} else if (process.argv[2] === 'apply') throw Error('missing shared provenance column');
NODE
ready() {
  if [[ $service == api ]]; then curl -fsS --max-time 4 http://127.0.0.1:8124/api/health >/dev/null 2>&1
  else docker exec "$container" node -e "fetch('http://127.0.0.1:3001/readyz',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; fi
}
for i in 0 1 2; do
  preflight "$i"; desired=$target; [[ $mode != rollback ]] || desired=$base
  docker image tag "$desired" "$tag"
  if [[ $(docker inspect -f '{{.Image}}' "$container") != "$desired" ]]; then
    "${compose[@]}" up -d --no-deps --no-build --pull never --force-recreate "$service"
  fi
  [[ $(docker inspect -f '{{.Image}}' "$container") == "$desired" ]] || fail "$service wrong image"
  deadline=$((SECONDS+120)); until ready; do (( SECONDS < deadline )) || fail "$service not ready; publisher must stay stopped"; sleep 2; done
  echo "$service $desired ready"
done
curl -fsS --max-time 15 http://127.0.0.1:3011/readyz >/dev/null || fail 'active public router cannot fetch from both exporters'
echo "Consumer $mode complete; web, public router and rate/auth configuration untouched."
