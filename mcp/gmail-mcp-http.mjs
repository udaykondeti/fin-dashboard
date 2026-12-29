#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// fin-dashboard Gmail MCP — Streamable HTTP transport
//
// The same six tools as the stdio server (gmail-mcp-core.mjs), served over HTTP
// so a client that connects by URL — notably n8n's "MCP Client Tool" node — can
// reach them. n8n: transport = Streamable HTTP, URL = http://<host>:<port>/mcp,
// Authentication = Bearer with MCP_HTTP_TOKEN.
//
// This endpoint exposes Gmail reads AND fin-dashboard DB writes, so it:
//   • REQUIRES a bearer token (MCP_HTTP_TOKEN) — it refuses to start without one;
//   • binds to 127.0.0.1 by default (set MCP_HTTP_HOST to widen, e.g. the
//     Tailscale IP) — do NOT put it on a public Cloudflare hostname.
//
// Stateful sessions: the client's `initialize` mints an Mcp-Session-Id; later
// requests (tools/list, tools/call) carry it and route back to the same server
// instance. This is what the MCP Streamable HTTP spec expects and what keeps a
// multi-request agent run (n8n) working — a stateless server would forget the
// initialize and reject every follow-up.
//
// Run:  MCP_HTTP_TOKEN=… node mcp/gmail-mcp-http.mjs   (or: npm run mcp:gmail:http)
// ─────────────────────────────────────────────────────────────────────────────

import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { randomUUID, timingSafeEqual } from 'crypto';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createGmailMcpServer } from './gmail-mcp-core.mjs';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
// gmail-mcp-core.mjs already loads .env, but load it here too so MCP_HTTP_*
// resolve even if this file's own env is read first.
require('dotenv').config({ path: join(__dirname, '..', '.env') });

const PORT  = Number(process.env.MCP_HTTP_PORT || 3010);
const HOST  = process.env.MCP_HTTP_HOST || '127.0.0.1';
const TOKEN = process.env.MCP_HTTP_TOKEN || '';

if (!TOKEN) {
  console.error('[gmail-mcp-http] Refusing to start: MCP_HTTP_TOKEN is not set.');
  console.error('  This endpoint exposes Gmail reads and fin-dashboard DB writes, so it must be');
  console.error('  bearer-protected. Add a long random MCP_HTTP_TOKEN to .env and restart.');
  process.exit(1);
}

/** Constant-time bearer compare; false on any length/encoding mismatch. */
function tokenOk(presented) {
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// sessionId -> transport (each with its own connected McpServer)
const transports = Object.create(null);

const app = express();
app.use(express.json({ limit: '8mb' }));

// Public, unauthenticated liveness probe (no secrets, no MCP access).
app.get('/healthz', (_req, res) =>
  res.json({ ok: true, server: 'fin-gmail', transport: 'streamable-http', sessions: Object.keys(transports).length }));

// Bearer auth on everything below.
app.use((req, res, next) => {
  const h = req.headers.authorization || '';
  const presented = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!tokenOk(presented)) {
    return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  }
  next();
});

// POST /mcp — client→server messages. `initialize` opens a session; everything
// else must carry its Mcp-Session-Id.
app.post('/mcp', async (req, res) => {
  try {
    const sid = req.headers['mcp-session-id'];
    let transport = sid ? transports[sid] : undefined;

    if (!transport && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => { transports[id] = transport; },
      });
      transport.onclose = () => {
        if (transport.sessionId) delete transports[transport.sessionId];
      };
      const server = createGmailMcpServer();
      await server.connect(transport);
    } else if (!transport) {
      return res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: no valid session. Send initialize first, then include Mcp-Session-Id.' },
        id: null,
      });
    }

    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[gmail-mcp-http] POST error:', e && e.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }
});

// GET /mcp (server→client SSE stream) and DELETE /mcp (session teardown) both
// just need to route to the existing session.
async function routeExisting(req, res) {
  const sid = req.headers['mcp-session-id'];
  const transport = sid ? transports[sid] : undefined;
  if (!transport) return res.status(400).send('Invalid or missing Mcp-Session-Id');
  await transport.handleRequest(req, res);
}
app.get('/mcp', routeExisting);
app.delete('/mcp', routeExisting);

app.listen(PORT, HOST, () => {
  console.error(`[gmail-mcp-http] fin-gmail MCP (Streamable HTTP) listening on http://${HOST}:${PORT}/mcp`);
});
