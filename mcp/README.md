# fin-dashboard Gmail MCP

An MCP server that lets an AI client read the connected Gmail inbox — **emails
and their attachments** (PDF, image OCR, DOCX, XLSX, CSV) — and write the
results into fin-dashboard as recurring **scheduled payments** or one-off
**transactions**.

The AI does the reasoning (what's a bill, the amount, the date); this server
does the plumbing (Gmail fetch, attachment extraction, DB writes).

## Prerequisites

1. **Gmail connected in the UI.** Open fin.kirakon.com and use the *Connect
   Gmail* banner. That stores the OAuth tokens this MCP reuses. (Needs
   `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` in `.env` — a Web-application OAuth
   client with redirect URI `https://fin.kirakon.com/api/gmail/callback`.)
2. **Deps installed:** `npm install` in the repo root.

## Run / test

```bash
npm run mcp:gmail          # stdio server — an MCP client spawns it
```

It waits silently for a client on stdin — that's correct for an MCP server.

## Register with a client

**Claude Desktop / mcphost / generic** — add to the client's MCP config:

```json
{
  "mcpServers": {
    "fin-gmail": {
      "command": "node",
      "args": ["mcp/gmail-mcp.mjs"],
      "cwd": "/Users/kiran/repos/fin-dashboard",
      "env": { "NODE_ENV": "production" }
    }
  }
}
```

`bash mcp/setup-gmail-mcp.sh` prints this snippet with absolute paths filled in.

## Over HTTP — for n8n and other URL-based clients

Clients that connect to an MCP server by **URL** (rather than spawning it) — such
as **n8n's "MCP Client Tool" node** — use the Streamable HTTP transport instead
of stdio. Same six tools; different front door (`mcp/gmail-mcp-http.mjs`).

Because this exposes Gmail reads **and** DB writes over the network, it is
**bearer-protected and refuses to start without a token**, and it binds to
`127.0.0.1` by default. Do **not** put it on a public Cloudflare hostname.

1. Set a token in `.env` (and optionally the port/host):
   ```
   MCP_HTTP_TOKEN=<long random string>     # e.g. `openssl rand -hex 32`
   MCP_HTTP_PORT=3011                       # default
   MCP_HTTP_HOST=127.0.0.1                  # default; set to the Tailscale IP to reach from another host
   ```
2. Run it:
   ```bash
   npm run mcp:gmail:http
   # or under PM2 (entry added to ecosystem.config.js):
   pm2 start ecosystem.config.js --only fin-gmail-mcp && pm2 save
   ```
   Liveness check (no token needed): `curl http://127.0.0.1:3011/healthz`
3. In n8n → your **AI Agent** → add an **MCP Client Tool** sub-node:
   - **Server Transport:** `Streamable HTTP`
   - **MCP Endpoint URL:** `http://127.0.0.1:3011/mcp` (n8n runs natively on the
     same Mini, so localhost works; use the Tailscale IP + `MCP_HTTP_HOST` to
     reach it from elsewhere)
   - **Authentication:** `Bearer` → the `MCP_HTTP_TOKEN` value
   - **Tools to Include:** `All`

The AI Agent can now call `search_finance_emails`, `read_email`,
`add_scheduled_payment`, `add_transaction`, etc. — the same flow as below.

## Which account it acts for

Resolved in order: `MCP_GMAIL_USER_ID` env → the seeded admin
(`kondetiudaykiran@gmail.com`) → the lowest user id.

## Tools

| Tool | What it does |
|------|--------------|
| `gmail_status` | Is Gmail configured / connected / credentials still valid |
| `search_finance_emails` | Find bill/invoice/statement emails (metadata + which attachments each has) |
| `read_email` | Full body **+ extracted attachment text** for one message |
| `add_scheduled_payment` | Upsert a recurring bill (dedup by name) |
| `add_transaction` | Insert a one-off transaction (dedup by Gmail messageId) |
| `list_scheduled_payments` | Read back existing recurring payments |

## Typical flow the AI runs

1. `search_finance_emails({ days: 14 })`
2. `read_email({ messageId })` — inspect body + attachment text
3. `add_scheduled_payment({ … })` or `add_transaction({ …, source_ref: messageId })`
4. `list_scheduled_payments()` to confirm

Writes land in the same SQLite DB the dashboard serves, so they show up
immediately at fin.kirakon.com.
