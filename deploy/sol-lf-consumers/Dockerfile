ARG BASE
FROM ${BASE} AS compile
WORKDIR /app
COPY patch.mjs verify.mjs /tmp/lf-check/
ARG SIGNALS_SHA
RUN node /tmp/lf-check/patch.mjs && ./node_modules/.bin/tsc --outDir /tmp/lf-dist && \
    cp /tmp/lf-dist/signals.js /tmp/lf-dist/public-export.js /tmp/lf-dist/periodic-scan.js dist/ && \
    printf '%s  %s\n' "$SIGNALS_SHA" dist/signals.js 2558640b42b74bef8758cc67542a1f02f431f118bb43d17fd499a337eba14cd2 dist/public-export.js 0e0c5c434fe3eb040ca85febee55fac325332c2203b7f4cd4dbf9d6528ece134 dist/periodic-scan.js | sha256sum -c - && \
    node --input-type=module -e "import {verify} from '/tmp/lf-check/verify.mjs'; await verify(k => import('./dist/'+k+'.js')); console.log('LF score/scan/public DTO checks passed')"

FROM ${BASE}
COPY --from=compile /app/src/signals.ts /app/src/db.ts /app/src/periodic-scan.ts /app/src/public-api-contract.ts /app/src/public-export.ts /app/src/
COPY --from=compile /app/dist/signals.js /app/dist/periodic-scan.js /app/dist/public-export.js /app/dist/
