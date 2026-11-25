# Blue-green rollout boundary


## Standalone public API rollout

The public `/api/v1/*` service is blue-green as a unit: each slot contains the public API process plus two private export-only readers. The main reader uses instance A's SQLite database; the FOMO reader uses `PUBLIC_API_FOMO_DATA_DIR`, which defaults to A's database to preserve the current configured FOMO upstream. Set it to another live database only when the configured FOMO upstream reads that database. Both readers mount database files and the shared market-data volume read-only, run no pollers, and apply no schema migrations.

The candidate slot starts both readers, checks their container health, then `/readyz` performs authenticated real exports through them before Caddy switches traffic. The previous API and its readers remain running through cutover and smoke checks. Failure restores the prior Caddy route; if Caddy rollback fails, the routed candidate and both readers remain running. Caddy manages `/api/v1/*` and `/readyz` in the same blue-green route block so readiness follows the active slot. The in-container WebSocket smoke reaches the host edge through Compose's `host.docker.internal:host-gateway` mapping; the HTTP status smoke runs from the host.

This keeps public data routes available while either dashboard API process restarts, provided the host and SQLite files remain available. It does not protect against host, disk, shared-volume, or incompatible-schema failures. Keep migrations backward-compatible with the running export readers using expand-contract; a migration that drops or changes columns they query can still interrupt Public API reads.

The A/B dashboard backends remain single-instance. Do not use instance B as a replacement for A: they own separate databases. The public API readers follow the configured source directories and never substitute a stale B database for an active upstream. Readers open SQLite with `readonly`, set `query_only`, and never invoke the writer startup path.

## Host I/O maintenance

Public API workers and read-only exporters still share the host's storage and Linux page cache. On 2026-11-05, investigation found all 13 post-rollout `502` responses in the observed overnight window at minute `:17`, shortly after hourly page-cache drops. Both exporter snapshot builds slowed at those times. This correlation identifies shared-host maintenance as a suspect; it does not distinguish cache eviction from filesystem trim or explain every connection reset.

With operator approval, execution of `/etc/cron.hourly/free` (`echo 1 > /proc/sys/vm/drop_caches`) and `/etc/cron.hourly/fstrim` (`fstrim /`) was disabled by removing their executable bits. Their contents remain unchanged. The existing weekly `fstrim.timer` remains enabled and active; no API restart or timeout/quota change is required.

Check the host policy with `run-parts --test /etc/cron.hourly`, `stat -c '%a %n' /etc/cron.hourly/free /etc/cron.hourly/fstrim`, and `systemctl status fstrim.timer`. The two hourly files should be mode `644` and absent from the `run-parts` output. Monitor kernel cache-drop messages, upstream failures, and snapshot durations across subsequent `:17` windows before claiming the incident is resolved. Do not induce a cache drop on production to reproduce the failure.

Rollback, only with operator approval: `chmod 755 /etc/cron.hourly/free /etc/cron.hourly/fstrim`. This restores both host-wide hourly jobs, not just Signal Scan behavior.

## Backend deployment boundary

The production A API owns request handling, database writes, pollers, schedules, and startup migrations. It is not safe to run two writable backend releases against the same SQLite files. Public API uptime during backend deploys is provided by the separate read-only export readers; it does not make the dashboard backend itself blue-green.

The export readers' schema contract is part of every backend deploy. Add new schema before relying on it; retain the columns and tables queried by the active readers until those readers have been rolled forward. Do not run a destructive migration that breaks an active reader.

## First host-edge migration

The existing web service publishes `127.0.0.1:8124`, while host daemons use that port. The deployed edge is host Caddy HTTP `:18080` → loopback dashboard `8124`; monitor HTTP `:8443` → loopback `8126`. Public API blue/green slots remain on loopback ports `3010` and `3011`, routed through the edge. A single managed Caddy route covers `/api/v1/*` and `/readyz`; the rollout's in-container WebSocket smoke reaches the edge through `host.docker.internal` mapped to the host gateway. Keep dashboard `BIND=127.0.0.1` and `BASE=http://167.86.101.228:18080`.

The IP edge is deployed and active. Future Caddy updates use `make edge-deploy`, which validates the current slot and health endpoints, backs up both Caddy files, installs and validates the replacement config, reloads Caddy, and rolls back on failure. The API route remains on the active slot through edge updates. Firebase Auth already lists `167.86.101.228` without scheme or port as an authorized domain; retain the existing Firebase `authDomain`. The dashboard still requires Google sign-in; OAuth sign-in was not exercised.

**HTTP risk:** dashboard authentication tokens travel in cleartext over HTTP. Prefer VPN or TLS protection; do not use the public HTTP edge for sensitive sessions on untrusted networks.

## Gate before dashboard backend blue-green

Dashboard API blue-green remains disabled until read and write paths are separated, the worker owns every poller/schedule and exclusive database writer lock, API instances open only read-only DB connections, unsafe migrations are rejected, readiness checks representative exports and release identity, and rollback can restore the prior writer without replaying dispatched mutations.

Until that gate is met, do not start a second dashboard backend against the live SQLite files. This does not block the standalone Public API rollout: it uses its own read-only data exporters and does not recreate either dashboard API.
