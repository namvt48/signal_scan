#!/usr/bin/env bash
# Called only by the instance-A Make target with a release-specific staging directory.
set -euo pipefail
umask 077
stage=$(realpath "$1")
step=$2
cd /root/signal_scan
[[ $stage =~ ^/root/signal_scan/deploy-backups/sol-lf-[0-9]{8}T[0-9]{6}Z$ ]]
exec 9>/root/signal_scan/deploy-backups/sol-lf-worker.lock
flock -n 9
image="signal-scan-sol-lf:${stage##*/}"
case "$step" in
prepare)
  [[ ! -e "$stage/worker-prepared" ]]
  # Preserve unrelated host Compose changes. Only the known LF service may be replaced.
  python3 - "$stage" <<'PY'
from pathlib import Path
import sys
root=Path(sys.argv[1]); current=Path('docker-compose.yml').read_text(); new=(root/'docker-compose.yml').read_text()
start=new.index('  sol-lf:\n'); end=new.index('  web:\n', start)
service=new[start:end]; marker='    networks:\n      - signal-scan-gateway\n'
assert service.count(marker)==1
if '  sol-lf:\n' in current:
    lo=current.index('  sol-lf:\n'); hi=current.index('  web:\n',lo)
    if current[lo:hi] not in (service,service.replace(marker,'')): raise SystemExit('unexpected live LF service drift')
else:
    lo=hi=current.index('  web:\n')
(root/'worker-compose.yml').write_text(current[:lo]+service+current[hi:])
PY
  cp -p docker-compose.yml "$stage/worker-before-compose.yml"
  sha256sum docker-compose.yml > "$stage/worker-before.sha256"
  docker build -t "$image" "$stage/watchers/sol_lf"
  docker run --rm --network none "$image" python -B -m watchers.sol_lf --help >/dev/null
  # Only the gateway owns provider credentials. Copy its existing A caller token
  # directly into a root-only worker environment, never to stdout or command arguments.
  python3 - "$stage" <<'PY'
from pathlib import Path
import json, os, re, subprocess, sys
root=Path(sys.argv[1]); dest=root/'worker.env'; envpath=Path('.env.sol-lf')
if envpath.exists():
    if envpath.is_symlink() or envpath.stat().st_mode & 0o077: raise SystemExit('insecure existing worker env file')
    (root/'worker-before.env').write_bytes(envpath.read_bytes())
    keep=[]
    for line in envpath.read_text().splitlines():
        if not line or line.lstrip().startswith('#'): continue
        key=line.partition('=')[0]
        if key in {'SOL_LF_RPC_URL','SOL_LF_ARCHIVE_RPC_URL','SOL_LF_GATEWAY_URL','SOL_LF_GATEWAY_TOKEN'}: continue
        if not re.fullmatch(r'SOL_LF_[A-Z_]+=(?:[1-9][0-9]*)',line): raise SystemExit('unexpected worker env option; review before migration')
        keep.append(line)
else: keep=['SOL_LF_REQUESTS_PER_MINUTE=60','SOL_LF_RPC_RPM=60']
def env(name):
    data=json.loads(subprocess.check_output(['docker','inspect',name]))[0]['Config']['Env'];return dict(x.split('=',1) for x in data)
token=env('signal_scan-api-1').get('GATEWAY_CALLER_TOKEN',''); gateway=env('signal_scan-gateway-1')
if token!=gateway.get('GATEWAY_TOKEN_A') or not re.fullmatch(r'[A-Za-z0-9_./+=:-]+',token): raise SystemExit('invalid A caller credential; no values logged')
with os.fdopen(os.open(dest,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as out:
    out.write('\n'.join([*keep,'SOL_LF_GATEWAY_URL=http://gateway:8130','SOL_LF_GATEWAY_TOKEN='+token,'']))
PY
  touch "$stage/worker-prepared"
  ;;
activate)
  test -f "$stage/worker-prepared"; sha256sum -c "$stage/worker-before.sha256"
  docker run --rm -i --network signal-scan-gateway --env-file "$stage/worker.env" "$image" python -B - <<'PY'
import json, time
from watchers.sol_lf.settings import Settings
from watchers.sol_lf.transport import ProviderError, Transport
s=Settings.from_env(); assert s.rpc_urls==('http://gateway:8130/v1/solana/lf-rpc',)
t=Transport(s); start=time.monotonic()
payload=b'{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"finalized"}]}'
for attempt in range(1,20):
    try:
        reply=json.loads(t.fetch(s.rpc_urls[0],payload))
        if type(reply.get('result')) is int and reply['result']>0:
            print('Authenticated LF gateway slot',reply['result'],'attempt',attempt,flush=True);break
        if (reply.get('error') or {}).get('code') not in (-32429,429): raise SystemExit('gateway returned invalid slot')
        delay=30
    except ProviderError as exc:
        if exc.status not in (429,503) and str(exc)!='provider_cooldown': raise
        delay=max(1,exc.retry_after)
    print('LF gateway throttled; wait seconds',delay,'probe',attempt,flush=True)
    if attempt==19 or time.monotonic()+delay-start>600: raise SystemExit('no confirmed usable LF RPC; previous worker unchanged')
    time.sleep(delay)
PY
  # Store() checks the migrated schema and the owner's restore marker before accepting jobs.
  docker run --rm --network none -v signal-scan-market-data:/market-data "$image" python -B -c 'from pathlib import Path; from watchers.sol_lf.store import Store; Store("/tmp/preflight.db", market=Path("/market-data/market.db")).close()'
  install -d watchers/sol_lf
  install -m 0644 "$stage"/watchers/sol_lf/*.py "$stage/watchers/sol_lf/Dockerfile" watchers/sol_lf/
  install -m 0600 "$stage/worker.env" .env.sol-lf
  install -m 0644 "$stage/worker-compose.yml" docker-compose.yml
  docker image tag "$image" signal_scan-sol-lf:latest
  docker compose config --quiet
  docker compose up -d --no-build --no-deps sol-lf
  ;;
*) exit 2;;
esac
