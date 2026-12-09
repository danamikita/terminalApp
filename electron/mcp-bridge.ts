// A small, always-on, localhost-only HTTP control channel for the MCP
// server (scripts/mcp-server.mjs) to drive this app: list folders/sessions,
// type into a terminal session, and drive/screenshot an embedded browser
// session. This is deliberately NOT the "Web Driver" feature (web-driver.ts)
// -- that one is opt-in, listens on all interfaces, and exists so a *phone*
// can reach it. This one exists so a `claude` CLI process running on the
// *same machine* (very likely inside one of this app's own terminal
// sessions) can control the app without the user flipping a toggle first.
//
// Security model: binds to 127.0.0.1 only, so nothing off-box can ever reach
// it regardless of firewall state. Every request still needs the per-launch
// token via the X-Bridge-Token header; the token is written (port + token)
// to mcp-bridge.json in the app's config dir on every launch, which is how
// the separate MCP server process (started fresh per Claude Code session)
// discovers how to reach the currently-running app. That file is as
// sensitive as config.json itself (same directory, same at-rest exposure)
// -- anyone who can read it and reach loopback can do anything a local
// script could already do to your shell.
import * as http from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { AppState } from '../src/types';

export interface McpBridgeDeps {
  getState: () => AppState;
  createSession: (
    folderId: string,
    command: string,
    shell?: string
  ) => { ok: true; sessionId: string } | { ok: false; error: string };
  writeToSession: (sessionId: string, data: string) => boolean;
  getSessionBuffer: (sessionId: string) => string | null;
  killSession: (sessionId: string) => boolean;
  createBrowserSession: (
    folderId: string,
    url?: string
  ) => { ok: true; id: string } | { ok: false; error: string };
  navigateBrowser: (id: string, url: string) => boolean;
  browserNav: (id: string, action: 'back' | 'forward' | 'reload' | 'stop') => boolean;
  clickBrowser: (id: string, x: number, y: number) => boolean;
  typeBrowser: (id: string, text: string) => boolean;
  pressBrowserKey: (id: string, key: string) => boolean;
  captureBrowserPng: (id: string) => Promise<Buffer | null>;
  getBrowserText: (id: string) => Promise<string | null>;
  killBrowserSession: (id: string) => boolean;
}

export interface McpBridgeHandle {
  port: number;
  token: string;
  stop: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function startMcpBridge(deps: McpBridgeDeps, configDir: string): Promise<McpBridgeHandle> {
  return new Promise((resolve, reject) => {
    const token = randomUUID();

    const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const pathname = (req.url || '').split('?')[0];

        if (req.headers['x-bridge-token'] !== token) {
          sendJson(res, 401, { ok: false, error: 'Missing or invalid X-Bridge-Token' });
          return;
        }

        try {
          if (req.method === 'GET' && pathname === '/state') {
            sendJson(res, 200, { ok: true, state: deps.getState() });
            return;
          }

          let m: RegExpMatchArray | null;

          if (req.method === 'POST' && (m = pathname.match(/^\/folder\/([^/]+)\/session$/))) {
            const { command, shell } = JSON.parse((await readBody(req)) || '{}');
            const result = deps.createSession(m[1], command || '', shell);
            if (!result.ok) return sendJson(res, 400, result);
            return sendJson(res, 200, { ok: true, sessionId: result.sessionId });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/session\/([^/]+)\/input$/))) {
            const { data } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.writeToSession(m[1], data || '');
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'GET' && (m = pathname.match(/^\/session\/([^/]+)\/buffer$/))) {
            const buffer = deps.getSessionBuffer(m[1]);
            if (buffer === null) return sendJson(res, 404, { ok: false, error: 'Session not found' });
            return sendJson(res, 200, { ok: true, buffer });
          }

          if (req.method === 'DELETE' && (m = pathname.match(/^\/session\/([^/]+)$/))) {
            const ok = deps.killSession(m[1]);
            return sendJson(res, 200, { ok });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/folder\/([^/]+)\/browser$/))) {
            const { url } = JSON.parse((await readBody(req)) || '{}');
            const result = deps.createBrowserSession(m[1], url);
            if (!result.ok) return sendJson(res, 400, result);
            return sendJson(res, 200, { ok: true, browserId: result.id });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/browser\/([^/]+)\/navigate$/))) {
            const { url } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.navigateBrowser(m[1], url || '');
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/browser\/([^/]+)\/nav$/))) {
            const { action } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.browserNav(m[1], action);
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/browser\/([^/]+)\/click$/))) {
            const { x, y } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.clickBrowser(m[1], Number(x), Number(y));
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/browser\/([^/]+)\/type$/))) {
            const { text } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.typeBrowser(m[1], text || '');
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'POST' && (m = pathname.match(/^\/browser\/([^/]+)\/key$/))) {
            const { key } = JSON.parse((await readBody(req)) || '{}');
            const ok = deps.pressBrowserKey(m[1], key || '');
            return sendJson(res, ok ? 200 : 404, { ok });
          }

          if (req.method === 'GET' && (m = pathname.match(/^\/browser\/([^/]+)\/screenshot$/))) {
            const png = await deps.captureBrowserPng(m[1]);
            if (!png) return sendJson(res, 404, { ok: false, error: 'Browser session not found' });
            return sendJson(res, 200, { ok: true, dataBase64: png.toString('base64') });
          }

          if (req.method === 'GET' && (m = pathname.match(/^\/browser\/([^/]+)\/text$/))) {
            const text = await deps.getBrowserText(m[1]);
            if (text === null) return sendJson(res, 404, { ok: false, error: 'Browser session not found' });
            return sendJson(res, 200, { ok: true, text });
          }

          if (req.method === 'DELETE' && (m = pathname.match(/^\/browser\/([^/]+)$/))) {
            const ok = deps.killBrowserSession(m[1]);
            return sendJson(res, 200, { ok });
          }

          sendJson(res, 404, { ok: false, error: 'No such route' });
        } catch (e) {
          sendJson(res, 500, { ok: false, error: (e as Error).message });
        }
      })();
    });

    server.on('error', reject);
    // 127.0.0.1, never '0.0.0.0' -- this channel is not meant to be reachable
    // from anywhere but this machine, unlike the opt-in Web Driver.
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      const tokenFile = path.join(configDir, 'mcp-bridge.json');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(tokenFile, JSON.stringify({ port, token }, null, 2), 'utf8');

      resolve({
        port,
        token,
        stop: () =>
          new Promise<void>((res2) => {
            try {
              fs.unlinkSync(tokenFile);
            } catch {
              // already gone
            }
            server.close(() => res2());
          }),
      });
    });
  });
}
