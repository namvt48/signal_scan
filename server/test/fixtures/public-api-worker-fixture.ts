import { createServer } from 'node:http';
import { installGracefulShutdown } from '../../src/http-lifecycle.js';
import { runPublicApiWorkers } from '../../src/public-api-workers.js';

runPublicApiWorkers(() => {
  if (process.env.PUBLIC_API_WORKER_FAIL === '1') process.exit(1);
  const server = createServer((_request, response) => {
    response.end(`${process.pid}`);
  });
  server.listen(Number(process.env.PORT), '127.0.0.1');
  installGracefulShutdown(server, { drainTimeoutMs: 1_000 });
});
