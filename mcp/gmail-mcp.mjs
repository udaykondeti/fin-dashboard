#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// fin-dashboard Gmail MCP — stdio transport
//
// Exposes the connected Gmail inbox to any MCP client that SPAWNS the server
// (Claude Desktop, Open WebUI, mcphost, …) so an AI can READ finance emails +
// their ATTACHMENTS and WRITE the results into fin.kirakon.com. The tools and
// account resolution live in gmail-mcp-core.mjs; this file only attaches the
// stdio transport. For a client that connects over a URL (n8n, etc.), use
// gmail-mcp-http.mjs instead.
//
// Run:      node mcp/gmail-mcp.mjs        (stdio — an MCP client spawns it)
// Register: bash mcp/setup-gmail-mcp.sh
// ─────────────────────────────────────────────────────────────────────────────

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createGmailMcpServer } from './gmail-mcp-core.mjs';

const server = createGmailMcpServer();
const transport = new StdioServerTransport();
await server.connect(transport);
