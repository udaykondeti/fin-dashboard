const path = require('path');
const root = __dirname;

module.exports = {
  apps: [
    {
      name: 'fin-dashboard',
      script: path.join(root, 'server/index.js'),
      cwd: root,
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 3001,
        DB_PATH: path.join(root, 'data/finance.db'),
        OLLAMA_BASE_URL: 'http://localhost:4000/v1',
        OLLAMA_MODEL: 'qwen3.5:9b',
        OLLAMA_API_KEY: process.env.LITELLM_MASTER_KEY,
      }
    },
    {
      name: 'ollama-watcher',
      script: path.join(root, 'scripts/groq-watcher.js'),
      cwd: root,
      instances: 1,
      autorestart: false,
      cron_restart: '*/5 * * * *',
      watch: false,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
        DB_PATH: path.join(root, 'data/finance.db'),
        OLLAMA_BASE_URL: 'http://localhost:4000/v1',
        OLLAMA_MODEL: 'qwen3.5:9b',
        OLLAMA_API_KEY: process.env.LITELLM_MASTER_KEY,
        OLLAMA_VISION_MODEL: 'vision',
      }
    },
    {
      // Daily "use all my emails to update my finances" sweep. Runs once a day
      // for every user with Gmail connected (no --email). A short overlap
      // window keeps it cheap and under Gmail quota; the sync is idempotent so
      // re-seeing an email is a no-op.
      name: 'fin-gmail-sync',
      script: path.join(root, 'scripts/gmail-finance-sync.js'),
      args: '--days 3',
      cwd: root,
      instances: 1,
      autorestart: false,
      cron_restart: '30 6 * * *',
      watch: false,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
        DB_PATH: path.join(root, 'data/finance.db'),
        OLLAMA_BASE_URL: 'http://localhost:4000/v1',
        OLLAMA_MODEL: 'qwen3.5:9b',
        OLLAMA_API_KEY: process.env.LITELLM_MASTER_KEY,
      }
    },
    {
      // Gmail MCP over Streamable HTTP, so URL-based MCP clients (n8n's "MCP
      // Client Tool" node) can reach the same six tools the stdio server
      // exposes. Bearer-protected (MCP_HTTP_TOKEN, read from .env — NOT set
      // here) and bound to 127.0.0.1 by default. Start once with
      // `pm2 start ecosystem.config.js --only fin-gmail-mcp && pm2 save`.
      name: 'fin-gmail-mcp',
      script: path.join(root, 'mcp/gmail-mcp-http.mjs'),
      exec_mode: 'fork',
      cwd: root,
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
        DB_PATH: path.join(root, 'data/finance.db'),
        MCP_HTTP_PORT: 3011,
        MCP_HTTP_HOST: '127.0.0.1',
      }
    }
  ]
};
