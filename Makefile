# =====================================================================
# signal_scan — Makefile deploy lên server (167.86.101.228) qua docker compose
#
# 2 container (docker-compose.yml):
#   web — nginx serves SPA + proxies /api/ to its instance-specific API alias
#   api — Node poller + SQLite + express (chỉ expose 3001 nội bộ, không publish)
#
# 2 instance song song: INSTANCE=a (mặc định, production) | INSTANCE=b (bản thứ 2).
#   Cột Clan chỉ hiện ở instance b (SHOW_CLAN=on) — a build với off nên ẩn hẳn.
#   FOMO chỉ bật ở instance b (SHOW_FOMO=on) — a/local không set nên code path vắng hẳn.
#   Tab title cũng theo instance: a=signal_scan, b=fomo (TITLE).
#
# Cú pháp:
#   make deploy              # instance a: copy source (web + server/, loại node_modules/dist) + build
#   make deploy INSTANCE=b   # instance b: dir /root/signal_scan_b, port 8125, DB ./data-b
#   make up   [INSTANCE=b]   # docker compose up -d + status
#   make down [INSTANCE=b]  # docker compose down
#   make restart [INSTANCE=b]# deploy + up
#   make gateway-deploy     # sync instance-a source, build + restart the shared gateway
#   make wallet-watch-deploy # deploy/restart Solana wallet watcher only
#   make fomo-watch-deploy  # deploy/restart only the FOMO swaps poller
#   make fomo-prod-deploy   # build/restart only the FOMO prod bridge
#   make ca-lifecycle-deploy # deploy CA admission/retention + affected wallet watchers only
#   make ca-description-deploy # deploy CA descriptions (dashboard API, public API, web/docs)
#   make logs / api-log / status / test / firewall
#
# Ghi chú:
# - SQLite nằm ở $(REMOTE_DIR)/data (bind mount ./data:/data) — `make ssh-rm`
#   XÓA CẢ DB! Backup = copy thư mục data/ trên server.
# - rsync excludes phải ANCHOR: `--exclude 'data*'` (không neo) khớp MỌI basename
#   nên đã nuốt src/services/dataStore.ts — file đó KHÔNG BAO GIỜ được deploy, lộ
#   ra 2026-09-24 khi web build fail vì ImportRow.clan chưa lên server. Đã đổi
#   thành '/data*' + '/keys' và thêm -c (so CONTENT, không chỉ size+mtime).
# - MODE=gmgn cần tạo server/.env TRÊN SERVER (từ server/.env.example) — file
#   .env chứa secret nên KHÔNG được deploy copy tự động. Mặc định MODE=mock
#   chạy full pipeline không cần key.
# - Instance a: port 8124 KHÔNG publish ra internet (BIND=127.0.0.1) — chỉ Caddy
#   (host) và daemon (host, --api-url http://127.0.0.1:8124) vào được. Công khai
#   duy nhất qua HTTP :18080; monitor dùng HTTP :8443. Instance b vẫn 0.0.0.0:8125.
# - UFW trên server hiện INACTIVE — Docker publish port trực tiếp qua iptables.
#   `firewall` mở các cổng cấu hình nhưng thực hiện lệnh UFW từ xa.
# - KHÔNG đụng /root/qd-crawler, /root/trading-monitor (project khác).
# =====================================================================

HOST      ?= root@167.86.101.228
GATEWAY_DIR := /root/signal_scan
SERVER    := 167.86.101.228
POLL_FLOWS_MS ?= 86400000
MIN_USD ?= 120
POLL_SETUP_MS ?= 10800000

# Instance selector: `make deploy INSTANCE=b` = second parallel deployment with its
# own dir/port/DB. Default `a` = primary deployment.
INSTANCE ?= a
ifeq ($(INSTANCE),b)
REMOTE_DIR ?= /root/signal_scan_b
PORT ?= 8125
DATA_DIR ?= data-b
PROJECT ?= signal_scan_b
SHOW_CLAN ?= on
TITLE ?= fomo
SHOW_FOMO ?= on
BIND ?= 0.0.0.0
DOMAIN ?=
FOMO_ALITA_SYNC ?= on
# Instance B preserves its legacy Solana exclusion; merged A requests Solana balances.
FOMO_SUPPORTED_CHAINS ?= 1,56,143,4663,5042,8453
else
REMOTE_DIR ?= /root/signal_scan
PORT ?= 8124
DATA_DIR ?= data
PROJECT ?= signal_scan
SHOW_CLAN ?= on
TITLE ?= signal_scan
SHOW_FOMO ?= on
BIND ?= 127.0.0.1
DOMAIN ?=
FOMO_ALITA_SYNC ?= off
FOMO_SUPPORTED_CHAINS ?= 1,56,143,4663,5042,8453,1399811149
endif
FOMO_BRIDGE_PORT ?= 8131
FOMO_ALITA_USER_ID ?= 2c43be94-b528-5fe2-9dc3-27837e009cc8
FOMO_ALITA_POLL_MS ?= 900000
FOMO_ALITA_TAG ?= Alita\ follow
# Health-check endpoint from the local machine.
ifeq ($(INSTANCE),a)
BASE ?= http://$(SERVER):18080
else
BASE ?= http://$(SERVER):$(PORT)
endif
LEGACY_CONTAINER := signal_scan

# Passed to every docker compose call so the two instances stay isolated.
FOMO_RUNTIME_OVERRIDES = $(foreach name,FOMO_UPSTREAM_ENABLED FOMO_REQUEST_QUOTA_MODE FOMO_MAX_REQUESTS_PER_MINUTE FOMO_MAX_REQUESTS_PER_HOUR FOMO_MAX_REQUESTS_PER_DAY FOMO_SUPPORTED_CHAINS,$(if $($(name)),$(name)=$($(name))))
COMPOSE_ENV := PORT=$(PORT) BIND=$(BIND) DATA_DIR=$(DATA_DIR) COMPOSE_PROJECT_NAME=$(PROJECT) INSTANCE=$(INSTANCE) SHOW_CLAN=$(SHOW_CLAN) TITLE=$(TITLE) SHOW_FOMO=$(SHOW_FOMO) POLL_FLOWS_MS=$(POLL_FLOWS_MS) POLL_SETUP_MS=$(POLL_SETUP_MS) MIN_USD=$(MIN_USD) FOMO_BRIDGE_PORT=$(FOMO_BRIDGE_PORT) FOMO_ALITA_SYNC=$(FOMO_ALITA_SYNC) FOMO_ALITA_USER_ID=$(FOMO_ALITA_USER_ID) FOMO_ALITA_POLL_MS=$(FOMO_ALITA_POLL_MS) FOMO_ALITA_TAG=$(FOMO_ALITA_TAG) $(FOMO_RUNTIME_OVERRIDES)

# Ports required by this deployment: IP edge and monitor on A; direct B port.
FIREWALL_PORTS := $(if $(filter a,$(INSTANCE)),18080 8443,$(PORT))

FILES     := Dockerfile nginx.conf docker-compose.yml docker-compose.gateway.yml docker-compose.public-api.yml docker-compose.monitor.yml monitor.caddy deploy/Caddyfile .dockerignore package.json package-lock.json tsconfig.json vite.config.ts index.html
SSH       := ssh -o BatchMode=yes -o ConnectTimeout=10 $(HOST)
SCP       := scp -o BatchMode=yes -o ConnectTimeout=10
RSYNC_SSH := ssh -o BatchMode=yes -o ConnectTimeout=10

# Keep the wallet-link DB exports, route policy and typed datastore adapters with their consumers.
FOMO_WALLET_DB_FILES := server/src/db.ts server/src/fomo-native-aliases.ts
FOMO_WALLET_API_FILES := server/src/api.ts server/src/auth.ts $(FOMO_WALLET_DB_FILES)
FOMO_WALLET_SIGNAL_FILES := server/src/signals.ts server/src/fomo-wallet-owners.ts
FOMO_WALLET_STORE_FILES := src/types.ts src/services/dataStore.ts src/services/restDataStore.ts src/services/fomoUserWallets.ts

# Existing release files must be backed up; only the two newly introduced modules may be absent.
FOMO_WALLET_NEW_MODULES := server/src/fomo-native-aliases.ts server/src/fomo-wallet-owners.ts
backup_wallet_release = cp --parents -p $(filter-out $(FOMO_WALLET_NEW_MODULES),$(1)) "$$backup"; for f in $(filter $(FOMO_WALLET_NEW_MODULES),$(1)); do if [ -e "$$f" ]; then cp --parents -p "$$f" "$$backup"; fi; done

FOMO_RELEASE_FILES := \
	docker-compose.yml \
	server/src/alert-feed.ts \
	$(FOMO_WALLET_API_FILES) \
	server/src/config.ts \
	server/src/fomo-api.ts \
	server/src/fomo-balance-retry.ts \
	server/src/fomo-balance-discovery.ts \
	server/src/fomo-position-reconciliation.ts \
	server/src/fomo-follow-sync.ts \
	server/src/poller.ts \
	server/src/public-api-contract.ts \
	server/src/public-export.ts \
	server/src/setup-cache.ts \
	$(FOMO_WALLET_SIGNAL_FILES) \
	server/src/shared/chain.ts \
	server/src/shared/chain-slugs.ts \
	server/src/providers/evm.ts \
	server/src/telegram-alert-settings.ts \
	server/src/monitor/alerts.ts \
	server/src/monitor/collector.ts \
	server/src/monitor/store.ts \
	server/src/monitor/telegram.ts \
	server/src/monitor/types.ts \
	server/public/monitor.html

CA_LIFECYCLE_RELEASE_FILES := \
	$(FOMO_WALLET_API_FILES) \
	server/src/config.ts \
	server/src/poller.ts \
	server/src/settings.ts \
	$(FOMO_WALLET_SIGNAL_FILES) \
	server/src/fomo-balance-discovery.ts \
	server/src/fomo-balance-retry.ts \
	server/src/fomo-api.ts \
	server/src/fomo-position-reconciliation.ts \
	server/src/fomo-follow-sync.ts \
	server/src/public-export-route.ts \
	server/src/signal-page.ts \
	server/src/sol-wallet-holdings.ts \
	server/src/sol-wallet-refresh.ts \
	server/src/sol-wallet-sync.ts \
	server/src/wallet-discovery-state.ts \
	server/src/wallet-holdings-discovery.ts

# Keep Telegram presentation deploy isolated from alert-state and API changes.
.PHONY: deploy up down restart logs api-log status test firewall ssh-rm gmgn-keygen gmgn-env gmgn-status gateway-up gateway-deploy gateway-chain-sync gateway-down gateway-log monitor-deploy monitor-restart monitor-alerts-deploy monitor-public-site-deploy monitor-telegram-format-deploy monitor-periodic-report-deploy routing-smoke fomo-prod-deploy fomo-watch-deploy fomo-evm-watch-deploy fomo-rpc-apply fomo-api-deploy fomo-release-deploy watchers-up fresh-retry-deploy market-data-reconcile cohort-labels-api-up nansen-egress-deploy frontend-deploy edge-deploy gmgn-wallet-activity-deploy
.PHONY: wallet-watch-deploy
.PHONY: ca-lifecycle-deploy ca-lifecycle-watchers-deploy
.PHONY: snapshot-history-deploy
.PHONY: wallet-watch-rpc-deploy

# Standalone partner API lifecycle on the selected production host.
PUBLIC_API_PROJECT := signal_scan_public_api
PUBLIC_API_COMPOSE = docker compose -p $(PUBLIC_API_PROJECT) -f docker-compose.public-api.yml
.PHONY: public-api-deploy public-api-bluegreen-deploy public-api-build public-api-up public-api-down public-api-logs public-api-status docs-deploy api-docs-web-deploy
.PHONY: public-api-runtime-deploy
.PHONY: ca-description-deploy
.PHONY: ca-export-deploy
CA_EXPORT_RELEASE_FILES := \
	$(FOMO_WALLET_API_FILES) \
	server/src/index.ts \
	$(FOMO_WALLET_SIGNAL_FILES) \
	server/src/ca-export-cache.ts \
	server/src/ca-export-data.ts \
	server/src/ca-export-route.ts \
	server/src/ca-export-worker.ts \
	src/App.tsx \
	$(FOMO_WALLET_STORE_FILES) \
	src/components/CaExportButton.tsx \
	src/components/TokenDescriptionRow.tsx
PUBLIC_API_FOMO_DATA_DIR ?= $(REMOTE_DIR)/$(DATA_DIR)

public-api-bluegreen-deploy:
	@test "$(INSTANCE)" = a || { echo 'public-api-bluegreen-deploy is restricted to INSTANCE=a'; exit 1; }
	rsync -azcR -e "$(RSYNC_SSH)" docker-compose.public-api.yml server/Dockerfile.public-api server/package.json server/package-lock.json $(FOMO_WALLET_API_FILES) $(FOMO_WALLET_SIGNAL_FILES) server/src/config.ts server/src/crawl.ts server/src/detail.ts server/src/gmgn-fw.ts server/src/solana-fw.ts server/src/http-lifecycle.ts server/src/log.ts server/src/http-observability.ts server/src/public-api.ts server/src/public-api-workers.ts server/src/public-api-contract.ts server/src/public-export-route.ts server/src/public-export-server.ts server/src/public-export-snapshot.ts server/src/public-export-snapshot-worker.ts server/src/public-export-pool.ts server/src/public-export-request-worker.ts server/src/public-export.ts deploy/bluegreen/public-api.sh $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && PUBLIC_API_A_DATA_DIR='$(REMOTE_DIR)/$(DATA_DIR)' PUBLIC_API_FOMO_DATA_DIR='$(PUBLIC_API_FOMO_DATA_DIR)' bash deploy/bluegreen/public-api.sh"

public-api-runtime-deploy: public-api-bluegreen-deploy

public-api-build:
	@test "$(INSTANCE)" = a || { echo 'public-api-build is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'cd $(REMOTE_DIR) && active=$$(cat deploy/bluegreen/public-api-active 2>/dev/null || printf blue); case "$$active" in blue) service=public-api; main=public-api-export-main; fomo=public-api-export-fomo;; green) service=public-api-green; main=public-api-export-main-green; fomo=public-api-export-fomo-green;; *) echo "invalid active slot: $$active" >&2; exit 1;; esac; INSTANCE=a PUBLIC_API_A_DATA_DIR="$(REMOTE_DIR)/$(DATA_DIR)" PUBLIC_API_FOMO_DATA_DIR="$(PUBLIC_API_FOMO_DATA_DIR)" $(PUBLIC_API_COMPOSE) build "$$service" "$$main" "$$fomo"'

public-api-up:
	@test "$(INSTANCE)" = a || { echo 'public-api-up is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'cd $(REMOTE_DIR) && active=$$(cat deploy/bluegreen/public-api-active 2>/dev/null || printf blue); case "$$active" in blue) service=public-api; main=public-api-export-main; fomo=public-api-export-fomo;; green) service=public-api-green; main=public-api-export-main-green; fomo=public-api-export-fomo-green;; *) echo "invalid active slot: $$active" >&2; exit 1;; esac; INSTANCE=a PUBLIC_API_A_DATA_DIR="$(REMOTE_DIR)/$(DATA_DIR)" PUBLIC_API_FOMO_DATA_DIR="$(PUBLIC_API_FOMO_DATA_DIR)" $(PUBLIC_API_COMPOSE) up -d "$$service" "$$main" "$$fomo"'

public-api-down:
	@test "$(INSTANCE)" = a || { echo 'public-api-down is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'cd $(REMOTE_DIR) && active=$$(cat deploy/bluegreen/public-api-active 2>/dev/null || printf blue); case "$$active" in blue) service=public-api; main=public-api-export-main; fomo=public-api-export-fomo;; green) service=public-api-green; main=public-api-export-main-green; fomo=public-api-export-fomo-green;; *) echo "invalid active slot: $$active" >&2; exit 1;; esac; INSTANCE=a PUBLIC_API_A_DATA_DIR="$(REMOTE_DIR)/$(DATA_DIR)" PUBLIC_API_FOMO_DATA_DIR="$(PUBLIC_API_FOMO_DATA_DIR)" $(PUBLIC_API_COMPOSE) stop "$$service" "$$main" "$$fomo"'

public-api-logs:
	@test "$(INSTANCE)" = a || { echo 'public-api-logs is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'cd $(REMOTE_DIR) && active=$$(cat deploy/bluegreen/public-api-active 2>/dev/null || printf blue); case "$$active" in blue) service=public-api; main=public-api-export-main; fomo=public-api-export-fomo;; green) service=public-api-green; main=public-api-export-main-green; fomo=public-api-export-fomo-green;; *) echo "invalid active slot: $$active" >&2; exit 1;; esac; INSTANCE=a PUBLIC_API_A_DATA_DIR="$(REMOTE_DIR)/$(DATA_DIR)" PUBLIC_API_FOMO_DATA_DIR="$(PUBLIC_API_FOMO_DATA_DIR)" $(PUBLIC_API_COMPOSE) logs -f "$$service" "$$main" "$$fomo"'

public-api-status:
	@test "$(INSTANCE)" = a || { echo 'public-api-status is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'cd $(REMOTE_DIR) && active=$$(cat deploy/bluegreen/public-api-active 2>/dev/null || printf blue); case "$$active" in blue) service=public-api; main=public-api-export-main; fomo=public-api-export-fomo;; green) service=public-api-green; main=public-api-export-main-green; fomo=public-api-export-fomo-green;; *) echo "invalid active slot: $$active" >&2; exit 1;; esac; INSTANCE=a PUBLIC_API_A_DATA_DIR="$(REMOTE_DIR)/$(DATA_DIR)" PUBLIC_API_FOMO_DATA_DIR="$(PUBLIC_API_FOMO_DATA_DIR)" $(PUBLIC_API_COMPOSE) ps "$$service" "$$main" "$$fomo"'

public-api-deploy:
	@test "$(INSTANCE)" = a || { echo 'public-api-deploy currently publishes through instance A only'; exit 1; }
	@$(MAKE) public-api-bluegreen-deploy INSTANCE=a

# Install the IP:port Caddy edge configuration on the host.
edge-deploy:
	$(SCP) deploy/Caddyfile $(HOST):/tmp/signal-scan-Caddyfile
	$(SCP) monitor.caddy $(HOST):/tmp/signal-scan-monitor.caddy
	$(SCP) deploy/ip-edge.sh $(HOST):/tmp/signal-scan-ip-edge.sh
	$(SSH) 'set -eu; install -m 0755 /tmp/signal-scan-ip-edge.sh /tmp/signal-scan-ip-edge.run; if /tmp/signal-scan-ip-edge.run /tmp/signal-scan-Caddyfile /tmp/signal-scan-monitor.caddy; then rm -f /tmp/signal-scan-ip-edge.run; else status=$$?; rm -f /tmp/signal-scan-ip-edge.run; exit "$$status"; fi'
# Publish the static developer docs (public/) through instance A's web container.
# Rebuilds/recreates `web` only: the API and public-api containers are untouched.
docs-deploy:
	@test "$(INSTANCE)" = a || { echo 'docs-deploy currently publishes through instance A only'; exit 1; }
	rsync -azc --delete -e "$(RSYNC_SSH)" public $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate web; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate web; fi"
	@sleep 2
	@for page in api-docs.html feature-history.html docs.css; do curl -fsS -o /dev/null -w "== HTTP %{http_code} — $(BASE)/$$page\n" "$(BASE)/$$page"; done

# Publish only the public API reference page; leave other local public/ edits alone.
api-docs-web-deploy:
	@test "$(INSTANCE)" = a || { echo 'api-docs-web-deploy is restricted to INSTANCE=a'; exit 1; }
	rsync -azc -e "$(RSYNC_SSH)" public/api-docs.html $(HOST):$(REMOTE_DIR)/public/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate web; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate web; fi"
	@curl -fsS -o /dev/null -w "== HTTP %{http_code} — $(BASE)/api-docs.html\n" "$(BASE)/api-docs.html"

# Deploy only the stored CA description API, summary UI, and public API reference.
# Reuse the existing server-side blue-green script without syncing its local changes.
ca-description-deploy:
	@test "$(INSTANCE)" = a || { echo 'ca-description-deploy is restricted to INSTANCE=a'; exit 1; }
	rsync -azcR -e "$(RSYNC_SSH)" $(FOMO_WALLET_API_FILES) server/src/token-description.ts server/src/public-api.ts server/src/public-api-contract.ts server/src/public-export.ts server/src/public-export-route.ts server/src/public-export-server.ts $(FOMO_WALLET_STORE_FILES) src/components/SignalTable.tsx src/components/TokenDescriptionRow.tsx src/index.css public/api-docs.html $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build api && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build api && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api; fi && timeout 120 sh -c 'until curl -fsS http://127.0.0.1:8124/api/health >/dev/null; do sleep 3; done'"
	$(SSH) "cd $(REMOTE_DIR) && PUBLIC_API_A_DATA_DIR='$(REMOTE_DIR)/$(DATA_DIR)' PUBLIC_API_FOMO_DATA_DIR='$(PUBLIC_API_FOMO_DATA_DIR)' bash deploy/bluegreen/public-api.sh && curl -fsS http://127.0.0.1:18080/api/v1/status >/dev/null"
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate web; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate web; fi && timeout 60 sh -c 'until curl -fsS http://127.0.0.1:8124/api-docs.html >/dev/null; do sleep 2; done'"


# Deploy only CA export and description-link source files; keep other worktree changes untouched.
ca-export-deploy:
	@test "$(INSTANCE)" = a || { echo 'ca-export-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/ca-export-$$stamp; install -d -m 0700 "$$backup"; for f in $(CA_EXPORT_RELEASE_FILES); do if [ -f "$$f" ]; then install -d -m 0700 "$$backup/$${f%/*}"; cp -p "$$f" "$$backup/$$f"; fi; done; printf "source backup: %s/%s\n" "$(REMOTE_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(CA_EXPORT_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build api web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api web; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build api web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api web; fi"
	$(SSH) 'set -eu; cd $(REMOTE_DIR); for attempt in $$(seq 1 30); do if curl -fsS http://127.0.0.1:8124/api/health >/dev/null; then break; fi; if [ "$$attempt" -eq 30 ]; then echo "instance A API health check failed"; exit 1; fi; sleep 1; done; test "$$(curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8124/)" = 200; export_status=$$(curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:8124/api/exports/cas.csv); test "$$export_status" = 401; $(COMPOSE_ENV) docker compose ps api web fomo-prod; echo "instance A API, web and protected export route OK"'

.PHONY: gmgn-fw-deploy
GMGN_FW_RELEASE_FILES := \
	$(FOMO_WALLET_API_FILES) $(FOMO_WALLET_SIGNAL_FILES) server/src/detail.ts server/src/gmgn-fw.ts server/src/poller.ts \
	server/src/providers/composite.ts server/src/providers/gmgn.ts server/src/providers/provider.ts \
	src/components/FocusedCaDetails.tsx src/components/FreshWalletChart.tsx src/components/SignalTable.tsx \
	src/components/TokenDetailPage.tsx src/lib/signalMetrics.ts src/types.ts

# Build all consumers before recreating only the market writer, dashboard API and web.
gmgn-fw-deploy:
	@test "$(INSTANCE)" = a || { echo 'gmgn-fw-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/gmgn-fw-$$stamp; install -d -m 0700 "$$backup"; for f in $(GMGN_FW_RELEASE_FILES); do if [ -f "$$f" ]; then install -d -m 0700 "$$backup/$${f%/*}"; cp -p "$$f" "$$backup/$$f"; fi; done; for svc in gateway api web; do image=$$(docker inspect -f "{{.Image}}" "signal_scan-$$svc-1"); docker image tag "$$image" "signal_scan-$$svc:rollback-$$stamp"; done; printf "source backup: %s/%s\n" "$(REMOTE_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(GMGN_FW_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd $(REMOTE_DIR); export $(COMPOSE_ENV); set --; gateway_env=; if [ -f /root/signal-scan-monitor/monitor.env ]; then set -- --env-file .env --env-file /root/signal-scan-monitor/monitor.env; gateway_env=/root/signal-scan-monitor/monitor.env; fi; gateway_compose() { if [ -n "$$gateway_env" ]; then docker compose --env-file "$$gateway_env" -f docker-compose.gateway.yml "$$@"; else docker compose -f docker-compose.gateway.yml "$$@"; fi; }; gateway_compose config --quiet; docker compose "$$@" config --quiet; gateway_compose build gateway; docker compose "$$@" build api web; gateway_compose up -d --no-deps gateway; docker compose "$$@" up -d --no-deps api web'

# Sync the frontend source and recreate only the web container (keeps API and WIP services untouched).
FRONTEND_RELEASE_FILES ?= src
frontend-deploy:
	@test "$(INSTANCE)" = a || { echo 'frontend-deploy is restricted to INSTANCE=a'; exit 1; }
	rsync -azcR -e "$(RSYNC_SSH)" $(FRONTEND_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate web; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate web; fi"
	$(SSH) "curl -fsS http://127.0.0.1:8124/api/health >/dev/null && echo 'instance A API health OK'"


routing-smoke:
	$(SSH) 'bash -s' < scripts/test_instance_routing.sh


deploy:
	$(SSH) "mkdir -p $(REMOTE_DIR)"
	$(SCP) -r $(FILES) $(HOST):$(REMOTE_DIR)/
	rsync -azc --delete --exclude node_modules --exclude dist --exclude .env --exclude public-api.env --exclude '/server/data*' --exclude '/data*' --exclude '/keys' -e "$(RSYNC_SSH)" server src public $(HOST):$(REMOTE_DIR)/
	rsync -azcR -e "$(RSYNC_SSH)" watchers/sol_lf/*.py watchers/sol_lf/Dockerfile $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose build && echo '== deploy OK — instance=$(INSTANCE) port=$(PORT) dir=$(REMOTE_DIR)'"

# Deploy only the Fresh retry gate fix to instance A; never sync/rebuild web or B.
fresh-retry-deploy:
	@test "$(INSTANCE)" = a || { echo 'fresh-retry-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SCP) server/src/poller.ts server/src/setup-cache.ts $(HOST):$(REMOTE_DIR)/server/src/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env build api && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose build api && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api; fi"
	sleep 3
	$(SSH) "curl -fsS http://127.0.0.1:8124/api/health >/dev/null && echo 'instance A API health OK'"

# Deploy only the T100 cadence and persistent BUY admission threshold on API A.
t100-buy-threshold-deploy:
	@test "$(INSTANCE)" = a || { echo 't100-buy-threshold-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/t100-buy-threshold-$$stamp; install -d -m 0700 "$$backup/server/src"; cp -p server/src/config.ts "$$backup/server/src/config.ts"; cp -p docker-compose.yml "$$backup/docker-compose.yml"; printf "source backup: %s/%s\n" "$(REMOTE_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/config.ts docker-compose.yml $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.yml config --quiet && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.yml build api && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.yml up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose -f docker-compose.yml config --quiet && $(COMPOSE_ENV) docker compose -f docker-compose.yml build api && $(COMPOSE_ENV) docker compose -f docker-compose.yml up -d --no-deps --force-recreate api; fi"
	$(SSH) "set -eu; for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do curl -fsS http://127.0.0.1:8124/api/health >/dev/null 2>&1 && break; if [ \$$attempt -eq 30 ]; then echo 'instance A API health check failed'; exit 1; fi; sleep 1; done; python3 -c 'import sqlite3; c=sqlite3.connect(\"/root/signal_scan/data/signal_scan.db\", timeout=10); c.execute(\"PRAGMA busy_timeout=10000\"); c.execute(\"BEGIN IMMEDIATE\"); c.execute(\"INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value\", (\"minUsd\", \"120\")); c.commit(); v=c.execute(\"SELECT value FROM settings WHERE key=?\", (\"minUsd\",)).fetchone()[0]; assert v == \"120\", v; print(\"persisted minUsd=\" + v); c.close()'; flows=\$$(docker exec signal_scan-api-1 node --input-type=module -e 'import {config} from \"./dist/config.js\"; console.log(config.pollFlowsMs)'); test \"\$$flows\" = 86400000; printf 'instance A API healthy; pollFlowsMs=%s; minUsd=120\n' \"\$$flows\""

# Deploy only the FOMO API and alert/telemetry backend files listed above.
fomo-api-deploy:
	@test "$(INSTANCE)" = a -o "$(INSTANCE)" = b || { echo 'fomo-api-deploy supports INSTANCE=a|b'; exit 1; }
	rsync -azcR -e "$(RSYNC_SSH)" $(FOMO_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env config --quiet && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env build api && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose config --quiet && $(COMPOSE_ENV) docker compose build api && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api; fi"
	sleep 3
	$(SSH) "curl -fsS http://127.0.0.1:$(PORT)/api/health >/dev/null && echo 'instance $(INSTANCE) API health OK'"

# Deploy only the uncapped token snapshot writer to production instance A.
snapshot-history-deploy:
	@test "$(INSTANCE)" = a || { echo 'snapshot-history-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/snapshot-history-$$stamp/server/src; install -d -m 0700 "$$backup"; cp -p server/src/ingest.ts "$$backup/ingest.ts"; printf "source backup: %s/deploy-backups/snapshot-history-%s/server/src/ingest.ts\\n" "$(REMOTE_DIR)" "$$stamp"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/ingest.ts $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd $(REMOTE_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env config --quiet; $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env build api; $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose config --quiet; $(COMPOSE_ENV) docker compose build api; $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api; fi; for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:$(PORT)/api/health >/dev/null 2>&1 && break; if [ "$$attempt" -eq 30 ]; then echo "API health check failed"; exit 1; fi; sleep 1; done; echo "instance $(INSTANCE) API health OK"'

# Ship only CA lifecycle/admission and wallet-discovery server sources; no web,
# gateway, B instance, or unrelated rsync --delete scope.
ca-lifecycle-deploy:
	@test "$(INSTANCE)" = a || { echo 'ca-lifecycle-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/ca-lifecycle-$$stamp; install -d -m 0700 "$$backup"; for f in $(CA_LIFECYCLE_RELEASE_FILES); do if [ -f "$$f" ]; then install -d -m 0700 "$$backup/$${f%/*}"; cp -p "$$f" "$$backup/$$f"; fi; done; printf "source backup: %s/%s\\n" "$(REMOTE_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(CA_LIFECYCLE_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd $(REMOTE_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env config --quiet; $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env build api; $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate api; else $(COMPOSE_ENV) docker compose config --quiet; $(COMPOSE_ENV) docker compose build api; $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate api; fi; for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:8124/api/health >/dev/null 2>&1 && break; if [ "$$attempt" -eq 30 ]; then echo "API health check failed"; exit 1; fi; sleep 1; done; for svc in api web; do cid=$$($(COMPOSE_ENV) docker compose ps -q "$$svc"); envs=$$(docker inspect --format "{{range .Config.Env}}{{println .}}{{end}}" "$$cid"); if printf "%s\\n" "$$envs" | grep -Eq "^(AUTH_DISABLED|VITE_AUTH_DISABLED)="; then echo "auth bypass flag present in $$svc container"; exit 1; fi; done; echo "instance A API healthy; auth bypass flags absent"'
	@$(MAKE) ca-lifecycle-watchers-deploy INSTANCE=a
	@$(MAKE) fomo-watch-deploy INSTANCE=a

# Restart only the SOL and EVM wallet watchers whose BUY payloads carry the
# tracking timestamp; leave the separate FOMO swaps watcher untouched.
ca-lifecycle-watchers-deploy:
	@test "$(INSTANCE)" = a || { echo 'ca-lifecycle-watchers-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; systemctl is-active --quiet wallet-watch.service; systemctl is-active --quiet fomo-evm-wallet-watch.service; stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=/opt/wallet-watch/deploy-backups/ca-lifecycle-$$stamp; install -d -m 0700 "$$backup/wallet/watchers/common" "$$backup/wallet/watchers/sol" "$$backup/evm/watchers/common" "$$backup/evm/watchers/evm"; for f in watchers/common/config.py watchers/common/emit.py; do cp -p "/opt/wallet-watch/$$f" "$$backup/wallet/$$f"; cp -p "/opt/fomo-wallet-watch/$$f" "$$backup/evm/$$f"; done; for f in watchers/sol/feed.py watchers/sol/recovery.py; do cp -p "/opt/wallet-watch/$$f" "$$backup/wallet/$$f"; done; for f in feed.py classify.py delivery.py journal.py; do cp -p "/opt/fomo-wallet-watch/watchers/evm/$$f" "$$backup/evm/watchers/evm/$$f"; done; printf "watcher backup: %s\\n" "$$backup"'
	$(SCP) watchers/common/config.py watchers/common/emit.py $(HOST):/opt/wallet-watch/watchers/common/
	$(SCP) watchers/sol/feed.py watchers/sol/recovery.py $(HOST):/opt/wallet-watch/watchers/sol/
	$(SCP) watchers/common/config.py watchers/common/emit.py $(HOST):/opt/fomo-wallet-watch/watchers/common/
	$(SCP) watchers/evm/feed.py watchers/evm/classify.py watchers/evm/delivery.py watchers/evm/journal.py $(HOST):/opt/fomo-wallet-watch/watchers/evm/
	$(SSH) 'set -eu; /opt/wallet-watch/venv/bin/python -m py_compile /opt/wallet-watch/watchers/common/config.py /opt/wallet-watch/watchers/common/emit.py /opt/wallet-watch/watchers/sol/feed.py /opt/wallet-watch/watchers/sol/recovery.py; /opt/wallet-watch/venv/bin/python -m py_compile /opt/fomo-wallet-watch/watchers/common/config.py /opt/fomo-wallet-watch/watchers/common/emit.py /opt/fomo-wallet-watch/watchers/evm/feed.py /opt/fomo-wallet-watch/watchers/evm/classify.py /opt/fomo-wallet-watch/watchers/evm/delivery.py /opt/fomo-wallet-watch/watchers/evm/journal.py; systemctl restart wallet-watch.service fomo-evm-wallet-watch.service; systemctl is-active --quiet wallet-watch.service; systemctl is-active --quiet fomo-evm-wallet-watch.service; systemctl show wallet-watch.service fomo-evm-wallet-watch.service -p ActiveState -p MainPID'

# Apply the monitor's B/Solana suppression before restarting either API.
fomo-release-deploy:
	@$(MAKE) monitor-alerts-deploy
	@$(MAKE) fomo-api-deploy


wallet-watch-deploy:
	$(SSH) 'set -eu; test -x /opt/wallet-watch/venv/bin/python; test -f /opt/wallet-watch/watchers/sol/feed.py; test -f /opt/wallet-watch/watchers/sol/classify.py; test -f /opt/wallet-watch/watchers/common/emit.py; test -f /opt/wallet-watch/watchers/common/price.py; systemctl is-active --quiet wallet-watch.service; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; stamp=$$(date +%Y%m%d%H%M%S); for rel in watchers/sol/feed.py watchers/sol/classify.py watchers/sol/recovery.py watchers/common/config.py watchers/common/emit.py watchers/common/price.py; do src=/opt/wallet-watch/$$rel; if [ -f "$$src" ]; then cp -p "$$src" "$$src.pre-recovery-$$stamp"; fi; done; printf "watcher backups: *pre-recovery-%s\\n" "$$stamp"'
	$(SCP) watchers/sol/feed.py watchers/sol/classify.py watchers/sol/recovery.py $(HOST):/opt/wallet-watch/watchers/sol/
	$(SCP) watchers/common/config.py watchers/common/emit.py watchers/common/price.py $(HOST):/opt/wallet-watch/watchers/common/
	$(SSH) "set -eu; /opt/wallet-watch/venv/bin/python -m py_compile /opt/wallet-watch/watchers/sol/feed.py /opt/wallet-watch/watchers/sol/recovery.py /opt/wallet-watch/watchers/sol/classify.py /opt/wallet-watch/watchers/common/config.py /opt/wallet-watch/watchers/common/emit.py /opt/wallet-watch/watchers/common/price.py; systemctl restart wallet-watch.service; systemctl is-active --quiet wallet-watch.service; systemctl show wallet-watch.service -p ActiveState -p MainPID"

wallet-watch-rpc-deploy:
	$(SSH) 'set -eu; systemctl is-active --quiet wallet-watch.service; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; install -d -o root -g root -m 0755 /opt/wallet-watch/deploy'
	$(SCP) deploy/set_wallet_watch_rpc_env.py deploy/apply_wallet_watch_rpc_env.sh $(HOST):/opt/wallet-watch/deploy/
	$(SSH) 'bash /opt/wallet-watch/deploy/apply_wallet_watch_rpc_env.sh'

fomo-evm-watch-deploy:
	$(SSH) "set -eu; test -x /opt/wallet-watch/venv/bin/python; test -f /opt/fomo-watch/fomo.env; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; install -d -m 0750 /opt/fomo-wallet-watch/watchers/common /opt/fomo-wallet-watch/watchers/evm /opt/fomo-wallet-watch/data /root/signal-scan-monitor/heartbeats"
	rsync -azc --delete --exclude '__pycache__' -e "$(RSYNC_SSH)" watchers/common/ $(HOST):/opt/fomo-wallet-watch/watchers/common/
	rsync -azc --delete --exclude '__pycache__' -e "$(RSYNC_SSH)" watchers/evm/ $(HOST):/opt/fomo-wallet-watch/watchers/evm/
	$(SCP) watchers/__init__.py $(HOST):/opt/fomo-wallet-watch/watchers/__init__.py
	$(SCP) deploy/fomo-evm-wallet-watch.service $(HOST):/etc/systemd/system/fomo-evm-wallet-watch.service
	$(SSH) "systemctl daemon-reload && systemctl reset-failed fomo-evm-wallet-watch.service && systemctl enable fomo-evm-wallet-watch.service && systemctl restart fomo-evm-wallet-watch.service && systemctl --no-pager --full status fomo-evm-wallet-watch.service"

# Deploy only the HTTP lane fix and metering, never unrelated classifiers or watcher trees.
EVM_WATCH_LANE_FILES := watchers/evm/delivery.py watchers/evm/feed.py watchers/evm/journal.py watchers/evm/lanes.py watchers/evm/main.py watchers/evm/rpc.py
.PHONY: evm-watch-lanes-deploy
evm-watch-lanes-deploy:
	@test "$(INSTANCE)" = a || { echo 'evm-watch-lanes-deploy requires INSTANCE=a'; exit 1; }
	@set -eu; backup=$$($(SSH) 'set -eu; cd /opt/fomo-wallet-watch; umask 077; mkdir -p deploy-backups; d=$$(mktemp -d deploy-backups/evm-lanes-XXXXXXXX); mkdir "$$d/release"; printf "%s" "$$d"'); \
	 rsync -azcR -e "$(RSYNC_SSH)" $(EVM_WATCH_LANE_FILES) deploy/fomo-evm-wallet-watch.service deploy/apply_evm_watch_lanes.sh $(HOST):/opt/fomo-wallet-watch/$$backup/release/; \
	 $(SSH) "cd /opt/fomo-wallet-watch && bash $$backup/release/deploy/apply_evm_watch_lanes.sh $$backup $(EVM_WATCH_LANE_FILES)"

# Build/restart only the read-only prod bridge. Credentials live in
# $(DATA_DIR)/fomo-prod-credentials and are never copied by a Makefile.
fomo-prod-deploy:
	rsync -azcR --exclude '__pycache__' -e "$(RSYNC_SSH)" server/fomo-prod $(HOST):$(REMOTE_DIR)/
	rsync -azc -e "$(RSYNC_SSH)" docker-compose.yml $(HOST):$(REMOTE_DIR)/docker-compose.yml
	$(SSH) "set -eu; cd $(REMOTE_DIR); install -d -m 0700 $(DATA_DIR)/fomo-prod-credentials $(DATA_DIR)/fomo-prod-guard; if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env build fomo-prod && $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate fomo-prod; else $(COMPOSE_ENV) docker compose build fomo-prod && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate fomo-prod; fi"

fomo-watch-deploy:
	$(SSH) "set -eu; test -x /opt/fomo-watch/venv/bin/python; test -f /opt/fomo-watch/fomo.env; test -f /etc/systemd/system/fomo-watch.service; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; install -d -o root -g root -m 0700 /opt/fomo-watch/logs; install -d -o root -g root -m 0755 /etc/systemd/system/fomo-watch.service.d"
	$(SCP) watchers/fomo/feed.py watchers/fomo/main.py $(HOST):/opt/fomo-watch/watchers/fomo/
	$(SCP) deploy/fomo-watch-polling.conf $(HOST):/etc/systemd/system/fomo-watch.service.d/30-poll-interval.conf
	$(SSH) "set -eu; /opt/fomo-watch/venv/bin/python -m py_compile /opt/fomo-watch/watchers/fomo/feed.py /opt/fomo-watch/watchers/fomo/main.py; systemctl daemon-reload; systemctl enable fomo-watch.service; systemctl restart fomo-watch.service; systemctl is-active --quiet fomo-watch.service; systemctl --no-pager --full status fomo-watch.service"

fomo-rpc-apply:
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d --force-recreate api; else $(COMPOSE_ENV) docker compose up -d --force-recreate api; fi"
	sleep 3
	$(SSH) "curl -fsS http://127.0.0.1:8124/api/health >/dev/null"
	@$(MAKE) fomo-evm-watch-deploy

# Start the three provisioned host watchers only after both APIs are ready.
watchers-up:
	$(SSH) "set -eu; curl -fsS http://127.0.0.1:8124/api/health >/dev/null; test -f /etc/cron.d/wallet-watch-watchdog; systemctl daemon-reload; systemctl enable --now wallet-watch.service fomo-watch.service fomo-evm-wallet-watch.service; systemctl is-active wallet-watch.service fomo-watch.service fomo-evm-wallet-watch.service"

# Bring up the staged cohort-label source privately; source/data are migrated once from 250.
cohort-labels-api-up:
	$(SSH) "set -eu; test -f /opt/ct-wallet-alpha-engine/data/wallet_portfolio_pnl.sqlite3; docker network inspect signal-scan-cohort-labels >/dev/null 2>&1 || docker network create signal-scan-cohort-labels; touch /opt/ct-wallet-alpha-engine/.env; chmod 600 /opt/ct-wallet-alpha-engine/.env"
	$(SCP) deploy/ct-wallet-alpha-engine.override.yml $(HOST):/opt/ct-wallet-alpha-engine/docker-compose.override.yml
	$(SCP) deploy/ct-wallet-alpha-engine.dockerignore $(HOST):/opt/ct-wallet-alpha-engine/.dockerignore
	$(SSH) "set -eu; cd /opt/ct-wallet-alpha-engine; docker compose config --quiet; docker compose build ct-wallet; docker compose up -d; timeout 60s sh -c 'until curl -fsS http://127.0.0.1:8081/api/health >/dev/null 2>&1; do sleep 1; done'; curl -fsS --max-time 30 http://127.0.0.1:8081/api/pnl/cohort-labels | jq -e '.schema == \"canonical_cohort_label_index_v1\" and .total_wallets > 0' >/dev/null; echo 'cohort API ready'"

# The gateway net is external: Compose will NOT create it, so every `up` (a, b, local)
# must ensure it exists first or `docker compose up` refuses to start.
up:
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "docker network inspect signal-scan-cohort-labels >/dev/null 2>&1 || docker network create signal-scan-cohort-labels"
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file /root/signal-scan-monitor/monitor.env up -d; else $(COMPOSE_ENV) docker compose up -d; fi"
	sleep 2
	@$(MAKE) status

down:
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose down && echo '== $(INSTANCE): container đã dừng + xóa'"

restart:
	@$(MAKE) deploy
	@$(MAKE) up

# ---------- request-plane gateway (its own compose project) ----------
# docker-compose.gateway.yml ships via $(FILES); the external net is created here too.
# Chain-only refresh: sync the shared chain maps into the gateway's build source
# and rebuild the shared gateway WITHOUT deploying/restarting instance A's API.
gateway-chain-sync:
	rsync -azcR -e "$(RSYNC_SSH)" server/src/shared/chain.ts server/src/shared/chain-slugs.ts server/src/monitor/telegram.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "cd $(GATEWAY_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d gateway; else docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d gateway; fi"

gateway-deploy:
	@$(MAKE) deploy INSTANCE=a
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "docker volume create signal-scan-market-data >/dev/null"
	$(SSH) "cd $(GATEWAY_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d gateway; else docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d gateway; fi"

# Build the two Solana callers on their own currently running images; the host tree can be ahead of either.
SOLANA_FW_BUILD_FILES := src/solana-fw.ts src/signals.ts src/gmgn-fw.ts src/detail.ts src/public-export.ts src/native-fw-queue.ts src/fw-rules.ts src/poller.ts src/db.ts \
	src/api.ts src/index.ts src/dashboard-snapshot.ts src/gateway/app.ts src/providers/solana.ts src/providers/solana-raw.ts src/providers/solana-fw-control.ts \
	src/providers/rpc-usage.ts src/shared/rpc-key.ts src/ratelimit/gate.ts src/ratelimit/spec.ts src/ratelimit/limiter.ts src/ratelimit/types.ts
SOLANA_FW_CHECK_FILES := test/solana.test.ts test/solana-fw-wire.test.ts test/solana-fw.test.ts test/solana-fw-budget.test.ts \
	test/native-fw-queue.test.ts test/signal-page.test.ts test/gateway/market-subscriptions.test.ts \
	test/ratelimit/limiter.test.ts test/ratelimit/gate.test.ts test/ratelimit/solana-via-layer.test.ts
.PHONY: solana-fw-deploy solana-fw-history-deploy
solana-fw-deploy solana-fw-history-deploy:
	@test "$(INSTANCE):$(REMOTE_DIR)" = a:/root/signal_scan || { echo 'solana-fw-deploy requires production A'; exit 1; }
	@test -n "$(SOLANA_FW_BUILD_SOURCE)" || { echo 'Set SOLANA_FW_BUILD_SOURCE to the reviewed server source directory'; exit 1; }
	@set -eu; backup=$$($(SSH) 'set -eu; cd $(REMOTE_DIR); umask 077; mkdir -p deploy-backups; d=$$(mktemp -d deploy-backups/solana-fw-XXXXXXXX); mkdir -p "$$d/build" "$$d/verify"; printf "%s" "$$d"'); \
	 printf 'Release and rollback directory: %s/%s\n' '$(REMOTE_DIR)' "$$backup"; \
	 (cd '$(SOLANA_FW_BUILD_SOURCE)' && rsync -azcR -e '$(RSYNC_SSH)' $(SOLANA_FW_BUILD_FILES) '$(HOST):$(REMOTE_DIR)'/"$$backup"/build/); \
	 (cd server && rsync -azcR -e '$(RSYNC_SSH)' $(SOLANA_FW_CHECK_FILES) '$(HOST):$(REMOTE_DIR)'/"$$backup"/verify/); \
	 rsync -azcR -e '$(RSYNC_SSH)' package.json src/lib/signalMetrics.ts '$(HOST):$(REMOTE_DIR)'/"$$backup"/verify/; \
	 $(SCP) deploy/apply_solana_fw.sh "$(HOST):$(REMOTE_DIR)/$$backup/"; \
	 $(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) bash $$backup/apply_solana_fw.sh $$backup $(if $(filter solana-fw-history-deploy,$@),history,full)"

# Stage only the shadow producer on A; leave API, export readers, bridge and browser running.
EVM_FW_GATEWAY_FILES := server/src/config.ts $(FOMO_WALLET_DB_FILES) server/src/poller.ts \
	server/src/shared/chain.ts server/src/fw-rules.ts server/src/providers/evm.ts \
	$(wildcard server/src/evm-fw*.ts server/src/providers/evm-fw*.ts)
.PHONY: evm-fw-alchemy-deploy
evm-fw-alchemy-deploy:
	@test "$(INSTANCE)" = a || { echo 'evm-fw-alchemy-deploy requires INSTANCE=a'; exit 1; }
	@set -eu; backup=$$($(SSH) 'set -eu; cd $(GATEWAY_DIR); umask 077; mkdir -p deploy-backups; d=$$(mktemp -d deploy-backups/evm-fw-XXXXXXXX); mkdir "$$d/release"; printf "%s" "$$d"'); \
	 rsync -azcR -e "$(RSYNC_SSH)" $(EVM_FW_GATEWAY_FILES) deploy/apply_evm_fw_alchemy.sh deploy/set_evm_fw_alchemy_env.py $(HOST):$(GATEWAY_DIR)/$$backup/release/; \
	 $(SSH) "cd $(GATEWAY_DIR) && bash $$backup/release/deploy/apply_evm_fw_alchemy.sh $$backup $(EVM_FW_GATEWAY_FILES)"

.PHONY: nansen-efficiency-gateway-deploy
# Ship paid-request accounting without the broad gateway-deploy source deletion.
nansen-efficiency-gateway-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-efficiency-gateway-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-efficiency-gateway-$$stamp; install -d -m 0700 "$$backup/server/src/gateway"; for f in app.ts credit.ts nansen.ts; do cp -p "server/src/gateway/$$f" "$$backup/server/src/gateway/$$f"; done; docker image tag signal_scan-gateway "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/gateway/app.ts server/src/gateway/credit.ts server/src/gateway/nansen.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) "set -eu; cd $(GATEWAY_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml config --quiet && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; else docker compose -f docker-compose.gateway.yml config --quiet && docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; fi"


.PHONY: nansen-fw-gateway-deploy
# Ship only the FW query pause; leave API, browser, and tunnel untouched.
nansen-fw-gateway-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-fw-gateway-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-fw-$$stamp; install -d -m 0700 "$$backup/server/src/gateway"; cp -p server/src/gateway/door.ts "$$backup/server/src/gateway/door.ts"; docker image tag signal_scan-gateway "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/gateway/door.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); set -- -f docker-compose.gateway.yml; if [ -f /root/signal-scan-monitor/monitor.env ]; then set -- --env-file /root/signal-scan-monitor/monitor.env "$$@"; fi; docker compose "$$@" config --quiet; docker compose "$$@" build gateway; docker compose "$$@" up -d --no-deps --force-recreate gateway'

.PHONY: nansen-source-retry-deploy
# Ship only the shared Nansen collector retry/freshness fix; leave API and browser untouched.
nansen-source-retry-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-source-retry-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-source-retry-$$stamp; install -d -m 0700 "$$backup/server/src"; cp -p server/src/poller.ts "$$backup/server/src/poller.ts"; docker image tag signal_scan-gateway "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/poller.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml config --quiet && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; else docker compose -f docker-compose.gateway.yml config --quiet && docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; fi; attempt=0; until curl -fsS --max-time 5 http://127.0.0.1:8130/health >/dev/null 2>&1; do attempt=$$((attempt + 1)); if [ $$attempt -ge 30 ]; then curl -fsS --max-time 10 http://127.0.0.1:8130/health >/dev/null; exit 1; fi; sleep 2; done'

.PHONY: nansen-cache-retention-deploy
# Ship only the cache retention fix to the shared gateway on instance A.
nansen-cache-retention-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-cache-retention-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-cache-retention-$$stamp; install -d -m 0700 "$$backup/server/src"; cp -p server/src/setup-cache.ts server/src/poller.ts "$$backup/server/src/"; image=$$(docker inspect -f "{{.Image}}" signal_scan-gateway-1); docker image tag "$$image" "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/setup-cache.ts server/src/poller.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); set -- -f docker-compose.gateway.yml; if [ -f /root/signal-scan-monitor/monitor.env ]; then set -- --env-file /root/signal-scan-monitor/monitor.env "$$@"; fi; docker compose "$$@" config --quiet; docker compose "$$@" build gateway; docker compose "$$@" up -d --no-deps --force-recreate gateway; attempt=0; until curl -fsS --max-time 5 http://127.0.0.1:8130/health >/dev/null; do attempt=$$((attempt + 1)); if [ $$attempt -ge 30 ]; then exit 1; fi; sleep 2; done'

.PHONY: t100-evidence-deploy
T100_GATEWAY_FILES := $(FOMO_WALLET_DB_FILES) server/src/ingest.ts server/src/poller.ts server/src/snapshot.ts server/src/t100-evidence.ts server/src/gateway/app.ts server/src/gateway/main.ts server/src/public-api-contract.ts
T100_WEB_FILES := src/components/T100Chart.tsx src/components/MetricHistoryChart.tsx src/lib/chartHistory.ts src/lib/format.ts src/types.ts
t100-evidence-deploy:
	@test "$(INSTANCE)" = a || { echo 't100-evidence-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/t100-evidence-$$stamp; install -d -m 0700 "$$backup"; for f in $(T100_GATEWAY_FILES) $(T100_WEB_FILES); do if [ -f "$$f" ]; then cp --parents -p "$$f" "$$backup/"; fi; done; for svc in gateway web; do image=$$(docker inspect -f "{{.Image}}" "signal_scan-$$svc-1"); docker image tag "$$image" "signal_scan-$$svc:rollback-$$stamp"; done; printf "T100 backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(T100_GATEWAY_FILES) $(T100_WEB_FILES) $(HOST):$(GATEWAY_DIR)/
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); set -- -f docker-compose.gateway.yml; if [ -f /root/signal-scan-monitor/monitor.env ]; then set -- --env-file /root/signal-scan-monitor/monitor.env "$$@"; fi; docker compose "$$@" config --quiet; docker compose "$$@" build gateway; docker compose "$$@" up -d --no-deps --force-recreate gateway; attempt=0; until curl -fsS --max-time 5 http://127.0.0.1:8130/health >/dev/null; do attempt=$$((attempt + 1)); if [ $$attempt -ge 30 ]; then exit 1; fi; sleep 2; done'
	$(SSH) "set -eu; cd $(REMOTE_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env build web && $(COMPOSE_ENV) docker compose --env-file .env --env-file /root/signal-scan-monitor/monitor.env up -d --no-deps --force-recreate web; else $(COMPOSE_ENV) docker compose build web && $(COMPOSE_ENV) docker compose up -d --no-deps --force-recreate web; fi"

.PHONY: sol-lf-consumers-persist
sol-lf-consumers-persist:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && printf '%s\n' '$(SOL_LF_RELEASE)' | grep -Exq 'sol-lf-[0-9]{8}T[0-9]{6}Z'
	$(SSH) 'cd $(REMOTE_DIR) && bash -s -- $(SOL_LF_RELEASE)' < deploy/sol_lf_persist_readers_a.sh

.PHONY: sol-lf-consumers-stage sol-lf-consumers-apply
sol-lf-consumers-stage sol-lf-consumers-apply:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && printf '%s\n' '$(SOL_LF_RELEASE)' | grep -Exq 'sol-lf-[0-9]{8}T[0-9]{6}Z'
	$(if $(filter sol-lf-consumers-stage,$@),rsync -azc -e "$(RSYNC_SSH)" deploy/sol-lf-consumers/ $(HOST):$(REMOTE_DIR)/deploy-backups/$(SOL_LF_RELEASE)/consumers/)
	$(SSH) 'cd $(REMOTE_DIR) && $(COMPOSE_ENV) bash deploy-backups/$(SOL_LF_RELEASE)/consumers/release.sh $(@:sol-lf-consumers-%=%)'

.PHONY: sol-lf-gateway-prepare sol-lf-gateway-apply sol-lf-gateway-verify sol-lf-gateway-rollback
sol-lf-gateway-prepare sol-lf-gateway-apply sol-lf-gateway-verify sol-lf-gateway-rollback:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && printf '%s\n' '$(SOL_LF_RELEASE)' | grep -Exq 'sol-lf-[0-9]{8}T[0-9]{6}Z'
	$(if $(filter sol-lf-gateway-prepare,$@),rsync -azc -e "$(RSYNC_SSH)" deploy/sol-lf-gateway/ $(HOST):$(REMOTE_DIR)/deploy-backups/$(SOL_LF_RELEASE)/gateway/)
	$(SSH) 'cd $(REMOTE_DIR) && INSTANCE=a COMPOSE_PROJECT_NAME=signal_scan bash deploy-backups/$(SOL_LF_RELEASE)/gateway/release.sh $(@:sol-lf-gateway-%=%)'

.PHONY: sol-lf-rpc-route-stage sol-lf-rpc-route-apply
sol-lf-rpc-route-stage sol-lf-rpc-route-apply:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && printf '%s\n' '$(SOL_LF_RELEASE)' | grep -Exq 'sol-lf-[0-9]{8}T[0-9]{6}Z'
	$(if $(filter sol-lf-rpc-route-stage,$@),rsync -azc -e "$(RSYNC_SSH)" deploy/sol-lf-rpc-route/ $(HOST):$(REMOTE_DIR)/deploy-backups/$(SOL_LF_RELEASE)/rpc-route/)
	$(SSH) 'cd $(REMOTE_DIR) && INSTANCE=a bash deploy-backups/$(SOL_LF_RELEASE)/rpc-route/release.sh $(@:sol-lf-rpc-route-%=%)'

.PHONY: sol-lf-worker-prepare sol-lf-worker-activate
sol-lf-worker-prepare sol-lf-worker-activate:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && printf '%s\n' '$(SOL_LF_RELEASE)' | grep -Exq 'sol-lf-[0-9]{8}T[0-9]{6}Z'
	$(if $(filter sol-lf-worker-prepare,$@),$(SSH) 'cd $(REMOTE_DIR) && umask 077 && mkdir -p deploy-backups && mkdir deploy-backups/$(SOL_LF_RELEASE)' && rsync -azcR -e "$(RSYNC_SSH)" docker-compose.yml deploy/sol_lf_worker_a.sh watchers/sol_lf/*.py watchers/sol_lf/Dockerfile $(HOST):$(REMOTE_DIR)/deploy-backups/$(SOL_LF_RELEASE)/)
	$(if $(filter sol-lf-worker-activate,$@),rsync -azc -e "$(RSYNC_SSH)" deploy/sol_lf_worker_a.sh $(HOST):$(REMOTE_DIR)/deploy-backups/$(SOL_LF_RELEASE)/deploy/)
	$(SSH) 'cd $(REMOTE_DIR) && $(COMPOSE_ENV) bash deploy-backups/$(SOL_LF_RELEASE)/deploy/sol_lf_worker_a.sh deploy-backups/$(SOL_LF_RELEASE) $(if $(filter sol-lf-worker-prepare,$@),prepare,activate)'

.PHONY: nansen-lf-deploy
# Install the LF pause switch; persist its state in instance A's gateway env.
nansen-lf-deploy: LF_PAUSED ?= 1
nansen-lf-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-lf-deploy is restricted to INSTANCE=a'; exit 1; }
	@case "$(LF_PAUSED)" in 0|1) ;; *) echo 'LF_PAUSED must be 0 or 1'; exit 1;; esac
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-lf-$$stamp; install -d -m 0700 "$$backup/server/src"; cp -p server/src/config.ts server/src/poller.ts "$$backup/server/src/"; cp -p /root/signal-scan-gateway/gateway.env "$$backup/"; image=$$(docker inspect -f "{{.Image}}" signal_scan-gateway-1); docker image tag "$$image" "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/config.ts server/src/poller.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); set -- -f docker-compose.gateway.yml; if [ -f /root/signal-scan-monitor/monitor.env ]; then set -- --env-file /root/signal-scan-monitor/monitor.env "$$@"; fi; \
	docker compose "$$@" config --quiet; docker compose "$$@" build gateway; \
	envfile=/root/signal-scan-gateway/gateway.env; tmp=$$(mktemp "$$envfile.XXXXXX"); trap "rm -f \"$$tmp\"" EXIT; \
	awk '"'"'!/^[[:space:]]*(export[[:space:]]+)?NANSEN_LF_PAUSED[[:space:]]*=/'"'"' "$$envfile" > "$$tmp"; printf "NANSEN_LF_PAUSED=%s\n" "$(LF_PAUSED)" >> "$$tmp"; mv "$$tmp" "$$envfile"; \
	docker compose "$$@" up -d --no-deps --force-recreate gateway; \
	attempt=0; until curl -fsS --max-time 5 http://127.0.0.1:8130/health >/dev/null; do attempt=$$((attempt + 1)); if [ $$attempt -ge 30 ]; then exit 1; fi; sleep 2; done'

.PHONY: nansen-account-alert-deploy
# Ship only the free Nansen account-balance probe needed by monitor resource alerts.
nansen-account-alert-deploy:
	@test "$(INSTANCE)" = a || { echo 'nansen-account-alert-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(GATEWAY_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/nansen-account-alert-$$stamp; install -d -m 0700 "$$backup/server/src/gateway"; cp -p server/src/gateway/app.ts "$$backup/server/src/gateway/app.ts"; docker image tag signal_scan-gateway "signal_scan-gateway:rollback-$$stamp"; printf "gateway backup: %s/%s\\n" "$(GATEWAY_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" server/src/gateway/app.ts server/src/gateway/nansen-account.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) "set -eu; cd $(GATEWAY_DIR); if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml config --quiet && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; else docker compose -f docker-compose.gateway.yml config --quiet && docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; fi"

# Deploy only the GMGN wallet-activity gateway change; no API/web source is synced.
gmgn-wallet-activity-deploy:
	rsync -azcR -e "$(RSYNC_SSH)" server/src/gateway/gmgn.ts server/src/gateway/app.ts $(HOST):$(GATEWAY_DIR)/
	$(SSH) "cd $(GATEWAY_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml config --quiet && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; else docker compose -f docker-compose.gateway.yml config --quiet && docker compose -f docker-compose.gateway.yml build gateway && docker compose -f docker-compose.gateway.yml up -d --no-deps --force-recreate gateway; fi"

# Deploy Fresh Wallet's direct Browserless door on VPS 250; keep the proxy file and all other Nansen routes unchanged.
nansen-egress-deploy:
	@$(MAKE) deploy INSTANCE=a
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "docker volume create signal-scan-market-data >/dev/null"
	@GATEWAY_DIR='$(GATEWAY_DIR)' deploy/nansen-egress/deploy.sh

# Quiesce the legacy tables, force-import only public rows, then restart the gateway
# so it merges the final A/B setup caches before resuming its single market poller.
market-data-reconcile:
	$(SSH) 'bash -s' < scripts/reconcile_market_data.sh

gateway-up:
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "docker volume create signal-scan-market-data >/dev/null"
	$(SSH) "cd $(REMOTE_DIR) && if [ -f /root/signal-scan-monitor/monitor.env ]; then docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d; else docker compose -f docker-compose.gateway.yml up -d; fi"

gateway-down:
	$(SSH) "cd $(REMOTE_DIR) && docker compose -f docker-compose.gateway.yml down"

gateway-log:
	$(SSH) "cd $(REMOTE_DIR) && docker compose -f docker-compose.gateway.yml logs -f gateway"

# ---------- public host monitor ----------

monitor-deploy:
	$(SSH) 'set -eu; dir=/root/signal-scan-monitor; envfile=$$dir/monitor.env; install -d -m 700 "$$dir"; if [ ! -f "$$envfile" ]; then umask 077; token=$$(openssl rand -hex 32); printf "MONITOR_API_TOKEN=%s\\nDISCORD_BOT_TOKEN=\\nDISCORD_CHANNEL_ID=\\nTELEGRAM_BOT_TOKEN=\\nTELEGRAM_CHAT_ID=\\nTELEGRAM_ALERT_THREAD_ID=\\nTELEGRAM_PERIODIC_CHAT_ID=\\nTELEGRAM_RESOURCE_CHAT_ID=\\n" "$$token" > "$$envfile"; fi; chmod 600 "$$envfile"; grep -q "^MONITOR_API_TOKEN=." "$$envfile"; install -d -m 0750 "$$dir/data" "$$dir/usage" "$$dir/heartbeats"; test -f /opt/fomo-watch/fomo_heartbeat; test -f /opt/wallet-watch/heartbeat; test -f /opt/fomo-watch/watchers/fomo/feed.py; test -f /opt/wallet-watch/watchers/common/state.py'
	$(SCP) watchers/fomo/feed.py watchers/fomo/main.py $(HOST):/opt/fomo-watch/watchers/fomo/
	$(SCP) watchers/common/state.py $(HOST):/opt/wallet-watch/watchers/common/state.py
	$(SSH) "systemctl restart fomo-watch.service wallet-watch.service"
	@$(MAKE) deploy
	$(SSH) "docker network create signal-scan-gateway || true"
	$(SSH) "docker volume create signal-scan-market-data >/dev/null"
	$(SSH) "cd /root/signal_scan && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml config --quiet && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml build gateway && docker compose --env-file /root/signal-scan-monitor/monitor.env -f docker-compose.gateway.yml up -d"
	@$(MAKE) up
	@$(MAKE) routing-smoke
	$(SCP) monitor.caddy $(HOST):/root/signal-scan-monitor/monitor.caddy
	$(SSH) "set -eu; backup_dir=\$$(mktemp -d /root/signal-scan-monitor/caddy-backup.XXXXXX); cp -a /etc/caddy/Caddyfile \"\$$backup_dir/Caddyfile\"; if [ -f /etc/caddy/monitor.caddy ]; then cp -a /etc/caddy/monitor.caddy \"\$$backup_dir/monitor.caddy\"; else touch \"\$$backup_dir/no-monitor-snippet\"; fi; install -m 0644 /root/signal-scan-monitor/monitor.caddy /etc/caddy/monitor.caddy; if ! grep -Fqx 'import /etc/caddy/monitor.caddy' /etc/caddy/Caddyfile; then printf '\\nimport /etc/caddy/monitor.caddy\\n' >> /etc/caddy/Caddyfile; fi; if ! caddy validate --config /etc/caddy/Caddyfile; then cp -a \"\$$backup_dir/Caddyfile\" /etc/caddy/Caddyfile; if [ -f \"\$$backup_dir/monitor.caddy\" ]; then cp -a \"\$$backup_dir/monitor.caddy\" /etc/caddy/monitor.caddy; else rm -f /etc/caddy/monitor.caddy; fi; exit 1; fi; ufw allow 8443/tcp; systemctl reload caddy"
	$(SSH) "set -eu; health_status=\$$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8126/healthz); dashboard_status=\$$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8126/); api_status=\$$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8126/api/snapshot); history_status=\$$(curl -sS -o /dev/null -w '%{http_code}' 'http://127.0.0.1:8126/api/history?hours=24'); printf 'internal health=%s dashboard=%s snapshot=%s history=%s\\n' \"\$$health_status\" \"\$$dashboard_status\" \"\$$api_status\" \"\$$history_status\"; test \"\$$health_status\" = 200; test \"\$$dashboard_status\" = 200; test \"\$$api_status\" = 200; test \"\$$history_status\" = 200"
	public_health=$$(curl -sS -o /dev/null -w '%{http_code}' http://$(SERVER):8443/healthz); dashboard=$$(curl -sS -o /dev/null -w '%{http_code}' http://$(SERVER):8443/); api=$$(curl -sS -o /dev/null -w '%{http_code}' http://$(SERVER):8443/api/snapshot); history=$$(curl -sS -o /dev/null -w '%{http_code}' 'http://$(SERVER):8443/api/history?hours=24'); printf 'public HTTP health=%s dashboard=%s snapshot=%s history=%s\n' "$$public_health" "$$dashboard" "$$api" "$$history"; test "$$public_health" = 200; test "$$dashboard" = 200; test "$$api" = 200; test "$$history" = 200

monitor-restart:
	$(SSH) "cd /root/signal_scan && docker compose --env-file /root/signal-scan-monitor/monitor.env -p signal_scan_monitor -f docker-compose.monitor.yml up -d --force-recreate monitor"

.PHONY: monitor-public-site-deploy
monitor-public-site-deploy:
	@test "$(INSTANCE)" = a || { echo 'monitor-public-site-deploy is restricted to INSTANCE=a'; exit 1; }
	rsync -azcR -e "$(RSYNC_SSH)" server/src/monitor/config.ts docker-compose.monitor.yml $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd /root/signal_scan; envfile=/root/signal-scan-monitor/monitor.env; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml config --quiet; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml build monitor; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml up -d --no-deps --force-recreate monitor; for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:8126/healthz >/dev/null 2>&1 && { echo monitor-health-ok; exit 0; }; sleep 1; done; echo monitor-health-failed; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml ps; exit 1'
monitor-alerts-deploy:
	rsync -azcR -e "$(RSYNC_SSH)" server/src/monitor/store.ts server/src/monitor/telegram.ts server/src/monitor/resource-alerts.ts server/src/monitor/ops-alerts.ts server/src/monitor/solana-credit.ts server/src/monitor/rpc-key-inventory.ts server/src/shared/rpc-key.ts server/src/monitor/nansen-daily-report.ts server/src/monitor/config.ts server/src/monitor/main.ts server/src/monitor/notifications.ts server/src/monitor/alerts.ts server/src/monitor/periodic-scan.ts server/src/monitor/collector.ts server/src/monitor/types.ts server/src/token-avatar.ts server/src/telegram-alert-settings.ts server/src/alert-feed.ts docker-compose.monitor.yml $(HOST):/root/signal_scan/
	$(SSH) 'set -eu; cd /root/signal_scan; envfile=/root/signal-scan-monitor/monitor.env; test -f "$$envfile"; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml config --quiet && docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml build monitor && docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml up -d --force-recreate monitor && for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:8126/healthz >/dev/null 2>&1 && { echo monitor-health-ok; exit 0; }; sleep 1; done; echo monitor-health-failed; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml ps; exit 1'

.PHONY: rpc-credit-alerts-deploy
RPC_CREDIT_SCOPE ?= all
# RPC_CREDIT_STAGE contains only reviewed, role-specific source overlays and their live baseline pins.
rpc-credit-alerts-deploy:
	@test '$(INSTANCE):$(REMOTE_DIR)' = a:/root/signal_scan && test -n '$(RPC_CREDIT_STAGE)'
	@set -eu; stage=$$(realpath '$(RPC_CREDIT_STAGE)'); test -f "$$stage/parents"; \
	 case '$(RPC_CREDIT_SCOPE)' in all) set -- api/src gateway/src monitor/src host verify;; \
	   watcher) set -- host/watchers/common/config.py host/watchers/sol/feed.py verify/test_sol_rpc_credit.py verify/test_sol_ws_refresh.py;; \
	   *) echo 'RPC_CREDIT_SCOPE must be all or watcher' >&2; exit 1;; esac; \
	 release=$$($(SSH) 'cd /root/signal_scan && umask 077 && mktemp -d deploy-backups/rpc-credit-XXXXXXXX'); \
	 printf 'Release and rollback directory: %s/%s\n' '$(REMOTE_DIR)' "$$release"; \
	 (cd "$$stage" && rsync -azcR -e '$(RSYNC_SSH)' "$$@" parents baseline '$(HOST):$(REMOTE_DIR)'/"$$release"/); \
	 $(SCP) deploy/apply_rpc_credit_alerts.sh '$(HOST):$(REMOTE_DIR)'/"$$release"/; \
	 $(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) bash $$release/apply_rpc_credit_alerts.sh $$release '$(RPC_CREDIT_SCOPE)'"

.PHONY: snapshot-cadence-deploy
# Each overlay is based on its running image; do not sync the whole dirty source tree.
snapshot-cadence-deploy:
	@test "$(INSTANCE):$(REMOTE_DIR)" = a:/root/signal_scan && test -n "$(CADENCE_STAGE)"
	@bash deploy/stage_snapshot_cadence.sh "$(HOST)" "$(CADENCE_STAGE)"

.PHONY: gmgn-fw-alert-deploy
GMGN_FW_ALERT_RELEASE_FILES := \
	server/src/alert-feed.ts $(FOMO_WALLET_DB_FILES) server/src/gmgn-fw.ts \
	server/src/monitor/alerts.ts server/src/monitor/store.ts server/src/monitor/telegram.ts

# Upgrade both readers before the gateway starts publishing GMGN observations.
gmgn-fw-alert-deploy:
	@test "$(INSTANCE)" = a || { echo 'gmgn-fw-alert-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/gmgn-fw-alert-$$stamp; install -d -m 0700 "$$backup"; $(call backup_wallet_release,$(GMGN_FW_ALERT_RELEASE_FILES)); for c in signal_scan-api-1 signal_scan-gateway-1 signal_scan_monitor-monitor-1; do image=$$(docker inspect -f "{{.Image}}" "$$c"); docker image tag "$$image" "$$c:rollback-$$stamp"; done; printf "source backup: %s/%s\n" "$(REMOTE_DIR)" "$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(GMGN_FW_ALERT_RELEASE_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd $(REMOTE_DIR); export $(COMPOSE_ENV); envfile=/root/signal-scan-monitor/monitor.env; test -f "$$envfile"; api() { docker compose --env-file .env --env-file "$$envfile" "$$@"; }; gateway() { docker compose --env-file "$$envfile" -f docker-compose.gateway.yml "$$@"; }; monitor() { docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml "$$@"; }; ready() { for attempt in $$(seq 1 30); do if curl -fsS "$$1" >/dev/null 2>&1; then echo "healthy: $$1"; return 0; fi; sleep 1; done; echo "health check failed: $$1"; return 1; }; for spec in "api api" "gateway gateway" "monitor monitor"; do set -- $$spec; "$$1" config --format json | python3 -c "import json,sys; e=json.load(sys.stdin)[\"services\"][sys.argv[1]].get(\"environment\") or {}; assert not ({\"AUTH_DISABLED\", \"VITE_AUTH_DISABLED\"} & set(e))" "$$2"; done; monitor build monitor; api build api; gateway build gateway; monitor up -d --no-deps monitor; ready http://127.0.0.1:8126/healthz; api up -d --no-deps api; ready http://127.0.0.1:8124/api/health; gateway up -d --no-deps gateway'

.PHONY: monitor-feed-recovery-deploy
MONITOR_FEED_RECOVERY_FILES := $(FOMO_WALLET_API_FILES) $(FOMO_WALLET_SIGNAL_FILES) \
	server/src/monitor/alerts.ts server/src/monitor/config.ts server/src/monitor/store.ts docker-compose.monitor.yml
monitor-feed-recovery-deploy:
	@test "$(INSTANCE)" = a || { echo 'monitor-feed-recovery-deploy is restricted to INSTANCE=a'; exit 1; }
	$(SSH) 'set -eu; cd $(REMOTE_DIR); stamp=$$(date -u +%Y%m%dT%H%M%SZ); backup=deploy-backups/monitor-feed-$$stamp; install -d -m 0700 "$$backup"; $(call backup_wallet_release,$(MONITOR_FEED_RECOVERY_FILES)); echo "backup=$$backup"'
	rsync -azcR -e "$(RSYNC_SSH)" $(MONITOR_FEED_RECOVERY_FILES) $(HOST):$(REMOTE_DIR)/
	$(SSH) 'set -eu; cd $(REMOTE_DIR); envfile=/root/signal-scan-monitor/monitor.env; api() { $(COMPOSE_ENV) docker compose --env-file .env --env-file "$$envfile" "$$@"; }; monitor() { docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml "$$@"; }; ready() { for attempt in $$(seq 1 30); do if curl -fsS "$$1" >/dev/null 2>&1; then echo "healthy: $$1"; return; fi; sleep 1; done; echo "health check failed: $$1"; return 1; }; test -f "$$envfile"; api config --format json | python3 -c "import json,sys; services=json.load(sys.stdin)[\"services\"]; assert all(not ({\"AUTH_DISABLED\",\"VITE_AUTH_DISABLED\"} & set(s.get(\"environment\") or {})) for s in (services[\"api\"], services[\"web\"]))"; monitor config --quiet; api config --quiet; monitor build monitor; api build api; if ! grep -q "^MONITOR_ALERT_A_NOT_BEFORE_MS=" "$$envfile"; then printf "\nMONITOR_ALERT_A_NOT_BEFORE_MS=%s\n" "$$(date +%s%3N)" >> "$$envfile"; fi; monitor config --format json | python3 -c "import json,sys; v=int(json.load(sys.stdin)[\"services\"][\"monitor\"][\"environment\"][\"MONITOR_ALERT_A_NOT_BEFORE_MS\"]); assert v > 0; print(\"alert_cutoff_ms=\"+str(v))"; monitor up -d --no-deps --force-recreate monitor; ready http://127.0.0.1:8126/healthz; api up -d --no-deps --force-recreate api; ready http://127.0.0.1:$(PORT)/api/health'

# Deploy only the Telegram alert formatter; preserve monitor state and APIs.
monitor-telegram-format-deploy:
	$(SCP) server/src/monitor/telegram.ts $(HOST):/root/signal_scan/server/src/monitor/telegram.ts
	$(SSH) 'set -eu; cd /root/signal_scan; docker compose --env-file /root/signal-scan-monitor/monitor.env -p signal_scan_monitor -f docker-compose.monitor.yml config --quiet; docker compose --env-file /root/signal-scan-monitor/monitor.env -p signal_scan_monitor -f docker-compose.monitor.yml build monitor; docker compose --env-file /root/signal-scan-monitor/monitor.env -p signal_scan_monitor -f docker-compose.monitor.yml up -d --force-recreate monitor; for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:8126/healthz >/dev/null 2>&1 && { echo monitor-health-ok; exit 0; }; sleep 1; done; echo monitor-health-failed; docker compose --env-file /root/signal-scan-monitor/monitor.env -p signal_scan_monitor -f docker-compose.monitor.yml ps; exit 1'
# Deploy separate periodic-channel routing; never fall back to the live-alert destination.
monitor-periodic-report-deploy:
	rsync -azcR -e "$(RSYNC_SSH)" server/src/monitor/telegram.ts server/src/monitor/periodic-scan.ts server/src/monitor/config.ts server/src/monitor/main.ts docker-compose.monitor.yml $(HOST):/root/signal_scan/
	$(SSH) 'set -eu; cd /root/signal_scan; envfile=/root/signal-scan-monitor/monitor.env; test -f "$$envfile"; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml config --format json | python3 -c "import json,sys; e=json.load(sys.stdin)[\"services\"][\"monitor\"][\"environment\"]; missing=[key for key in (\"TELEGRAM_BOT_TOKEN\",\"TELEGRAM_CHAT_ID\") if not e.get(key)]; periodic=(e.get(\"TELEGRAM_PERIODIC_CHAT_ID\") or \"\").strip(); alert=(e.get(\"TELEGRAM_CHAT_ID\") or \"\").strip(); assert not missing, \"Missing Telegram alert config: \" + \", \".join(missing); assert not periodic or periodic != alert, \"TELEGRAM_PERIODIC_CHAT_ID must differ from TELEGRAM_CHAT_ID\"; print(\"periodic Telegram reports disabled until a separate channel is configured\" if not periodic else \"periodic Telegram channel configured\")"; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml config --quiet; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml build monitor; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml up -d --force-recreate monitor; for attempt in $$(seq 1 30); do curl -fsS http://127.0.0.1:8126/healthz >/dev/null 2>&1 && { echo monitor-health-ok; exit 0; }; sleep 1; done; echo monitor-health-failed; docker compose --env-file "$$envfile" -p signal_scan_monitor -f docker-compose.monitor.yml ps; exit 1'

logs:
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose logs -f web"

api-log:
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose logs -f api"

status:
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose ps --format 'table {{.Name}}  {{.Status}}  {{.Ports}}'; \
		curl -s -m 5 -o /dev/null -w 'HTTP %{http_code} — web localhost:$(PORT)\n' localhost:$(PORT)/ || echo 'web chưa phản hồi'; \
		curl -s -m 5 localhost:$(PORT)/api/health && echo ' — /api/health OK (qua nginx)' || echo 'api chưa phản hồi qua nginx'"

# health check TỪ MÁY LOCAL — đúng kịch bản 'xem từ ngoài qua internet'.
# Instance a: qua https://$(DOMAIN) (port 8124 đã bị chặn khỏi internet).
test:
	@curl -s -m 8 -o /dev/null -w '== HTTP %{http_code} — $(BASE)/\n' $(BASE)/ \
		|| echo '== KHÔNG vào được từ ngoài — nếu là instance a thì kiểm tra Caddy (systemctl status caddy); nếu là b thì kiểm tra firewall panel của VPS provider'
	@curl -s -m 8 $(BASE)/api/health && echo ' — /api/health OK' || echo '== /api/health KHÔNG truy cập được từ ngoài'

firewall:
	$(SSH) "for p in $(FIREWALL_PORTS); do ufw allow \$$p/tcp >/dev/null 2>&1; done; ufw status verbose | head -5"
	@sleep 1
	@$(MAKE) test

ssh-rm:
	$(SSH) "cd $(REMOTE_DIR) 2>/dev/null && $(COMPOSE_ENV) docker compose down --remove-orphans; \
		docker rm -f $(LEGACY_CONTAINER) 2>/dev/null; \
		rm -rf $(REMOTE_DIR) && echo 'đã xóa $(REMOTE_DIR) trên server (+ DB trong data/ — cẩn thận!)'"

# ---------- GMGN key setup (MODE=gmgn) ----------
# Quy trình 3 bước: make gmgn-keygen → paste public key tại gmgn.ai/ai lấy API key
# → make gmgn-env (điền GMGN_API_KEY + GMGN_BASE_URL) → make restart
# Private key sinh NGAY TRÊN SERVER (keys/, chmod 600) — không bao giờ rời server.

GMGN_KEY_DIR := $(REMOTE_DIR)/keys

gmgn-keygen:
	$(SSH) "mkdir -p $(GMGN_KEY_DIR) && cd $(GMGN_KEY_DIR) && \
		if [ ! -f gmgn-private.pem ]; then \
			openssl genpkey -algorithm ed25519 -out gmgn-private.pem 2>/dev/null && \
			openssl pkey -in gmgn-private.pem -pubout -out gmgn-public.pem 2>/dev/null && \
			openssl pkey -in gmgn-private.pem -outform DER 2>/dev/null | od -An -tx1 | tr -d ' \n' > gmgn-private.hex && \
			chmod 600 gmgn-private.pem gmgn-private.hex && echo '== keypair mới đã sinh:'; \
		else echo '== keypair ĐÃ TỒN TẠI (không sinh lại — dùng key cũ):'; fi && \
		echo && echo '===== PUBLIC KEY (copy TOÀN BỘ khối bên dưới, paste vào gmgn.ai/ai) =====' && \
		cat gmgn-public.pem && \
		echo '===== hết public key ====='"

gmgn-env:
	$(SSH) "cd $(REMOTE_DIR) && sh server/scripts/gmgn-env.sh"

gmgn-status:
	$(SSH) "cd $(REMOTE_DIR) && $(COMPOSE_ENV) docker compose exec -T api printenv MODE 2>/dev/null | sed 's/^/MODE=/'; \
		test -f server/.env && echo '.env tồn tại' || echo '.env CHƯA có — đang chạy MODE=mock'; \
		curl -s -m 5 localhost:$(PORT)/api/health && echo"
