import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { agentRegistry } from './agent-registry.js';
import { sessionManager } from './session-manager.js';
import { orchestrator } from './orchestrator.js';
import type { OrchestratorEvent } from './types.js';

const WEB_DIR = join(process.cwd(), 'web');
const PORT = Number(process.env.PORT ?? 3000);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveStatic(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  let urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  // 防路径穿越
  const safe = normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(WEB_DIR, safe);
  if (!filePath.startsWith(WEB_DIR)) {
    res.writeHead(403);
    res.end('forbidden');
    return true;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => (buf += c));
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = req.url ?? '/';
  const [path, queryStr] = url.split('?');
  const query = new URLSearchParams(queryStr ?? '');

  // /api/agents
  if (path === '/api/agents' && req.method === 'GET') {
    json(res, 200, agentRegistry.all());
    return true;
  }

  // /api/sessions
  if (path === '/api/sessions' && req.method === 'GET') {
    json(res, 200, sessionManager.listSessions());
    return true;
  }
  if (path === '/api/sessions' && req.method === 'POST') {
    const body = await readBody(req);
    const s = sessionManager.createSession(body.title ?? '新会话');
    json(res, 200, s);
    return true;
  }

  // /api/sessions/:id
  const m = path.match(/^\/api\/sessions\/([^/]+)$/);
  if (m && req.method === 'GET') {
    const session = sessionManager.getSession(m[1]);
    if (!session) {
      json(res, 404, { error: 'session not found' });
      return true;
    }
    const messages = sessionManager.getMessages(m[1]);
    json(res, 200, { session, messages });
    return true;
  }
  if (m && req.method === 'PATCH') {
    const body = await readBody(req);
    if (typeof body.title === 'string') sessionManager.updateTitle(m[1], body.title);
    json(res, 200, sessionManager.getSession(m[1]));
    return true;
  }

  return false;
}

export function startServer() {
  const server = createServer(async (req, res) => {
    if ((req.url ?? '').startsWith('/api/')) {
      try {
        const handled = await handleApi(req, res);
        if (!handled) json(res, 404, { error: 'not found' });
      } catch (e) {
        json(res, 500, { error: String(e) });
      }
      return;
    }
    const served = await serveStatic(req, res);
    if (!served) {
      res.writeHead(404);
      res.end('not found');
    }
  });

  const wss = new WebSocketServer({ server, path: '/' });

  wss.on('connection', (ws: WebSocket) => {
    ws.on('message', async (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: 'invalid json' }));
        return;
      }

      if (msg.type === 'message') {
        const sessionId: string = msg.sessionId;
        const text: string = msg.text ?? '';
        if (!sessionManager.getSession(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'session not found' }));
          return;
        }
        const emit = (event: OrchestratorEvent) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
        };
        try {
          await orchestrator.handleUserMessage(sessionId, text, emit);
        } catch (e) {
          emit({ type: 'error', sessionId, message: String(e) });
          emit({ type: 'turn_end', sessionId });
        }
      }
    });

    ws.send(JSON.stringify({ type: 'connected' }));
  });

  server.listen(PORT, () => {
    console.log(`multi-agent-system running: http://localhost:${PORT}`);
  });
}
