// mcpGmailClient.js — Fin's MCP client to the standalone Gmail MCP server.
//
// Fin does NOT hold Gmail credentials or do its own OAuth for the finance sync.
// It connects to the independent Gmail MCP server (which owns the creds) and
// reads mail through it. Point GMAIL_MCP_PATH at that server; default is the
// hub checkout on the Mini.
//
// The MCP SDK is ESM; this CommonJS module loads it via dynamic import().
const path = require('path');
const fs = require('fs');
const os = require('os');

let _client = null;
let _connecting = null;

function serverPath() {
  return process.env.GMAIL_MCP_PATH ||
    path.join(process.env.HOME || os.homedir(), 'repos', 'kirakon-devdesk', 'gmail-mcp', 'server.mjs');
}

function isAvailable() {
  try { return fs.existsSync(serverPath()); } catch { return false; }
}

async function getClient() {
  if (_client) return _client;
  if (_connecting) return _connecting;
  _connecting = (async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({
      command: process.execPath,          // node
      args: [serverPath()],
      env: { ...process.env },            // creds are loaded by the server's own .env
    });
    const client = new Client({ name: 'fin-gmail-sync', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    _client = client;
    _connecting = null;
    return client;
  })();
  return _connecting;
}

function _parse(res) {
  const text = (res?.content || []).filter(p => p.type === 'text').map(p => p.text).join('');
  try { return JSON.parse(text); } catch { return { _raw: text }; }
}

async function searchEmails(query, maxResults = 50) {
  const c = await getClient();
  const r = await c.callTool({ name: 'gmail_search', arguments: { query, max_results: Math.min(maxResults, 50) } });
  return _parse(r).messages || [];
}

async function getEmail(id) {
  const c = await getClient();
  const r = await c.callTool({ name: 'gmail_get_message', arguments: { id } });
  return _parse(r);
}

async function close() {
  if (_client) { try { await _client.close(); } catch { /* ignore */ } _client = null; }
}

module.exports = { isAvailable, searchEmails, getEmail, close, serverPath };
