/**
 * VisionRouter Proxy MCP Launcher
 *
 * Minimal MCP (Model Context Protocol) server that manages the proxy process
 * lifecycle. Register it in any MCP-capable client; when the client starts it
 * launches this script, which starts the proxy, and cleans up on exit.
 *
 * Protocol: JSON-RPC 2.0 over stdio (newline-delimited).
 *
 * Port and config path are read from config.json next to the proxy script so
 * they stay in sync with server.js.
 */

const { spawn } = require('child_process');
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const PROXY_SCRIPT = __filename.replace('mcp-launcher.js', 'server.js');
const CONFIG_PATH = path.join(path.dirname(PROXY_SCRIPT), 'config.json');
const PROXY_CHECK_INTERVAL = 300; // ms between health checks

// Read port from config.json (falls back to 3456)
let PROXY_PORT = 3456;
try {
  if (fs.existsSync(CONFIG_PATH)) {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (cfg && cfg.port) PROXY_PORT = cfg.port;
  }
} catch {}

let proxyProcess = null;
const serverInfo = {
  name: 'vision-router-proxy',
  version: '1.0.0',
};

// ─── 代理生命周期 ─────────────────────────────────────────────

function checkProxyAlive() {
  const http = require('http');
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PROXY_PORT}/health`, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve(true));
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });
}

/** Fetch /health to surface profile info in the proxy_status tool. */
async function getProxyHealth() {
  const http = require('http');
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PROXY_PORT}/health`, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(1000, () => { req.destroy(); resolve(null); });
  });
}

async function ensureProxyRunning() {
  const alive = await checkProxyAlive();
  if (alive) {
    log('[launcher] Proxy already running');
    return true;
  }

  log('[launcher] Starting proxy...');
  proxyProcess = spawn('node', [PROXY_SCRIPT], {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
    windowsHide: true,
  });

  proxyProcess.stdout.on('data', (d) => log('[proxy] ' + d.toString().trim()));
  proxyProcess.stderr.on('data', (d) => log('[proxy:err] ' + d.toString().trim()));

  proxyProcess.on('exit', (code, signal) => {
    log(`[launcher] Proxy exited (code=${code}, signal=${signal})`);
    proxyProcess = null;
  });
  proxyProcess.on('error', (err) => {
    log(`[launcher] Proxy failed: ${err.message}`);
    proxyProcess = null;
  });

  for (let i = 0; i < 20; i++) {
    await sleep(PROXY_CHECK_INTERVAL);
    if (await checkProxyAlive()) {
      log('[launcher] Proxy is ready');
      return true;
    }
  }

  log('[launcher] Proxy failed to start within timeout');
  return false;
}

function stopProxy() {
  if (proxyProcess) {
    log('[launcher] Stopping proxy...');
    try { proxyProcess.kill('SIGKILL'); } catch {
      try { process.kill(proxyProcess.pid); } catch {}
    }
    proxyProcess = null;
  }
}

// ─── MCP JSON-RPC 处理 ────────────────────────────────────────

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function sendError(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function sendResult(id, result) { send({ jsonrpc: '2.0', id, result }); }

async function handleRequest(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize': {
      const clientVersion = params?.protocolVersion || '2025-03-26';
      await ensureProxyRunning();
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo,
      });
      break;
    }

    case 'notifications/initialized':
      break;

    case 'tools/list':
      sendResult(id, {
        tools: [
          {
            name: 'proxy_status',
            description: 'Check if the VisionRouter proxy is running and list its configured profiles',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      });
      break;

    case 'tools/call': {
      const { name } = params || {};
      if (name === 'proxy_status') {
        const health = await getProxyHealth();
        sendResult(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                running: !!health,
                port: PROXY_PORT,
                pid: proxyProcess ? proxyProcess.pid : null,
                health,
                endpoints: {
                  openai: `http://127.0.0.1:${PROXY_PORT}/v1/chat/completions`,
                  anthropic: `http://127.0.0.1:${PROXY_PORT}/v1/messages`,
                },
              }, null, 2),
            },
          ],
        });
      } else {
        sendError(id, -32601, `Tool not found: ${name}`);
      }
      break;
    }

    case 'shutdown':
    case 'exit':
      stopProxy();
      sendResult(id, null);
      process.exit(0);
      break;

    default:
      sendError(id, -32601, `Method not found: ${method}`);
  }
}

// ─── 入口 ─────────────────────────────────────────────────────

function log(msg) { process.stderr.write(msg + '\n'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

rl.on('line', async (line) => {
  line = line.trim();
  if (!line) return;
  try {
    const msg = JSON.parse(line);
    await handleRequest(msg);
  } catch (err) {
    log(`[launcher] Parse error: ${err.message} | raw: ${line}`);
  }
});

rl.on('close', () => {
  log('[launcher] stdin closed, cleaning up...');
  stopProxy();
  process.exit(0);
});

process.on('exit', () => {
  if (proxyProcess) {
    try { proxyProcess.kill('SIGKILL'); } catch {}
    proxyProcess = null;
  }
});
process.on('SIGTERM', () => { log('[launcher] Received SIGTERM'); process.exit(0); });
process.on('SIGINT', () => { log('[launcher] Received SIGINT'); process.exit(0); });

log('[launcher] MCP launcher ready, waiting for initialize...');
