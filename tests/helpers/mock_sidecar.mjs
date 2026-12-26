import http from 'node:http';

export class MockResponse {
  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
    this.body = body;
    this.contentType = contentType;
    this.status = status;
    this.headers = headers || {};
  }
}

export function createLoopbackMockSidecarApp(fixedToken = null) {
  return class MockSidecarApp {
    #pages = new Map();
    #apis = new Map();
    #server = null;
    #port = 0;
    #token = fixedToken ?? process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '';

    page(routePath, handler) {
      this.#pages.set(routePath, handler);
    }

    api(routePath, handler, method = 'POST') {
      if (!this.#apis.has(routePath)) {
        this.#apis.set(routePath, new Map());
      }
      this.#apis.get(routePath).set(method.toUpperCase(), handler);
    }

    get port() {
      return this.#port;
    }

    run() {
      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET' && this.#token) {
          const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token');
          if (provided !== this.#token) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' }));
            return;
          }
        }

        const sendResponseObj = (result) => {
          if (result instanceof MockResponse || (result && typeof result === 'object' && result.contentType && result.body !== undefined)) {
            res.writeHead(result.status || 200, {
              'Content-Type': result.contentType,
              ...(result.headers || {}),
            });
            res.end(result.body);
            return true;
          }
          return false;
        };

        if (req.method === 'GET' && this.#pages.has(url.pathname)) {
          const content = await this.#pages.get(url.pathname)();
          if (sendResponseObj(content)) return;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
          return;
        }

        if (this.#apis.has(url.pathname)) {
          const methodMap = this.#apis.get(url.pathname);
          if (!methodMap.has(req.method)) {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed', code: 'METHOD_NOT_ALLOWED' }));
            return;
          }
          const handler = methodMap.get(req.method);
          let body = '';
          req.on('data', (chunk) => {
            body += chunk;
          });
          req.on('end', async () => {
            try {
              const data = body ? JSON.parse(body) : {};
              const result = await handler(data);
              if (sendResponseObj(result)) return;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(result));
            } catch (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: err.message, code: 'INTERNAL_ERROR' }));
            }
          });
          return;
        }

        res.writeHead(404);
        res.end('Not found');
      });

      this.#server = server;
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          this.#port = server.address().port;
          resolve(server);
        });
      });
    }

    close() {
      return new Promise((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
    }

    stop() {
      return this.close();
    }
  };
}

export function getCiSidecarOverrides() {
  if (process.env.SERIAL_MONITOR_CI_ONLY === '1') {
    return {
      SidecarApp: createLoopbackMockSidecarApp(),
      Response: MockResponse,
    };
  }
  return {};
}
