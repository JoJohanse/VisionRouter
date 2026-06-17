/**
 * VisionRouter Proxy
 *
 * A generic vision proxy that gives ANY text-only model the ability to "see"
 * images. When a request contains images, the proxy:
 *   1. Calls a (possibly different) vision-capable model to describe the images
 *   2. Replaces the images in the request with the text descriptions
 *   3. Forwards the now text-only request to the configured text model
 *
 * Two fully independent, same-format passthrough paths (no cross-format
 * conversion between OpenAI and Anthropic):
 *
 *   OpenAI path:    POST /v1/chat/completions  (OpenAI client  -> OpenAI upstream)
 *   Anthropic path: POST /v1/messages          (Anthropic client -> Anthropic upstream)
 *
 * The vision call is initiated internally by the proxy and uses whatever
 * `format` the profile's `vision` block declares, independent of the entry path.
 *
 * All vendor/model configuration lives in config.json (next to this file, or
 * path given via --config). See config.example.json.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// ─── 配置加载 ─────────────────────────────────────────────────

const CONFIG_PATH = (() => {
  const idx = process.argv.indexOf('--config');
  if (idx !== -1 && process.argv[idx + 1]) return path.resolve(process.argv[idx + 1]);
  return path.join(__dirname, 'config.json');
})();

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`[config] Not found: ${CONFIG_PATH}`);
    console.error(`[config] Copy config.example.json to config.json and fill in your vendors.`);
    process.exit(1);
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error(`[config] Failed to parse ${CONFIG_PATH}: ${err.message}`);
    process.exit(1);
  }

  const errors = validateConfig(raw);
  if (errors.length) {
    console.error('[config] Invalid configuration:');
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  return raw;
}

function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') return ['config must be an object'];
  if (!cfg.profiles || typeof cfg.profiles !== 'object' || Object.keys(cfg.profiles).length === 0) {
    errors.push('profiles must be a non-empty object');
    return errors;
  }
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (!p.text) { errors.push(`profile "${name}" missing "text" block`); continue; }
    const te = validateEndpoint(p.text, `profile "${name}".text`);
    errors.push(...te);
    if (p.vision) {
      const ve = validateEndpoint(p.vision, `profile "${name}".vision`);
      errors.push(...ve);
    }
  }
  if (cfg.defaultProfile && !cfg.profiles[cfg.defaultProfile]) {
    errors.push(`defaultProfile "${cfg.defaultProfile}" not found in profiles`);
  }
  return errors;
}

function validateEndpoint(ep, label) {
  const errs = [];
  if (!ep) { errs.push(`${label} is missing`); return errs; }
  if (!['openai', 'anthropic'].includes(ep.format)) errs.push(`${label}.format must be "openai" or "anthropic"`);
  if (!ep.host) errs.push(`${label}.host is required`);
  if (!ep.model) errs.push(`${label}.model is required`);
  if (!ep.apiKey) errs.push(`${label}.apiKey is required`);
  if (ep.basePath === undefined) errs.push(`${label}.basePath is required (use "" for none)`);
  return errs;
}

const CONFIG = loadConfig();
const PORT = CONFIG.port || 3456;

// ─── Profile 解析 ─────────────────────────────────────────────

/**
 * Resolve which profile to use for an incoming request.
 *
 * The client's requested model name is treated as the profile name. If it
 * doesn't match any profile, fall back to defaultProfile. We also strip an
 * optional "-low|-medium|-high" reasoning-effort suffix (and an optional
 * "-auto-version") so callers can request reasoning depth via the model name.
 */
function resolveProfile(requestedModel) {
  const SUPPORTED_VARIANTS = ['low', 'medium', 'high'];
  const lower = (requestedModel || '').toLowerCase();

  let variant = null;
  let stripped = lower;
  const m = stripped.match(/^(.*?)-(low|medium|high)$/);
  if (m) { variant = m[2]; stripped = m[1]; }
  // tolerate an "-auto-version" infix some clients append
  stripped = stripped.replace(/-auto-version$/, '');

  if (CONFIG.profiles[requestedModel]) {
    return { profile: CONFIG.profiles[requestedModel], profileName: requestedModel, variant };
  }
  if (CONFIG.profiles[stripped]) {
    return { profile: CONFIG.profiles[stripped], profileName: stripped, variant };
  }
  if (CONFIG.defaultProfile && CONFIG.profiles[CONFIG.defaultProfile]) {
    return { profile: CONFIG.profiles[CONFIG.defaultProfile], profileName: CONFIG.defaultProfile, variant };
  }
  return { profile: null, profileName: null, variant };
}

// ─── 通用工具 ─────────────────────────────────────────────────

function extractApiKey(headers) {
  const xKey = headers['x-api-key'] || '';
  if (xKey) return xKey.trim();
  const auth = headers['authorization'] || headers['Authorization'] || '';
  return auth.replace(/^Bearer\s+/i, '').trim();
}

/**
 * Generic HTTPS POST. Returns an object { statusCode, headers, body } (buffered)
 * once the full response is received. The `endpoint` is appended to
 * `host + basePath`. `format` selects the auth header style.
 */
function httpsRequest(host, basePath, endpoint, bodyJson, apiKey, format) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(bodyJson);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(bodyStr),
    };
    if (format === 'anthropic') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
    const options = {
      hostname: host,
      path: `${basePath || ''}${endpoint}`,
      method: 'POST',
      headers,
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

/** Generic HTTPS POST that resolves with the raw stream for piping. */
function httpsStream(host, basePath, endpoint, bodyJson, apiKey, format) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(bodyJson);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(bodyStr),
    };
    if (format === 'anthropic') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }
    const options = {
      hostname: host,
      path: `${basePath || ''}${endpoint}`,
      method: 'POST',
      headers,
    };
    const req = https.request(options, (res) => resolve(res));
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

// ═══════════════════════════════════════════════════════════════
// OpenAI 路径 (POST /v1/chat/completions)
// ═══════════════════════════════════════════════════════════════

function openaiHasImages(content) {
  return Array.isArray(content) && content.some((p) => p.type === 'image_url');
}

/** Ask the vision model (OpenAI format) to describe images. Returns text. */
async function openaiDescribeImages(textParts, imageUrls, visionEp) {
  const visionContent = [];
  if (textParts.length > 0) {
    visionContent.push({
      type: 'text',
      text: `User context: ${textParts.join('\n')}\n\nDescribe the image(s) in detail, including any text, code, diagrams, or visual elements.`,
    });
  } else {
    visionContent.push({
      type: 'text',
      text: 'Describe this image in detail, especially any text, code, diagrams, or visual elements.',
    });
  }
  for (const url of imageUrls) {
    visionContent.push({ type: 'image_url', image_url: { url } });
  }

  try {
    const result = await httpsRequest(
      visionEp.host, visionEp.basePath, '/chat/completions',
      { model: visionEp.model, messages: [{ role: 'user', content: visionContent }], max_tokens: 4096, stream: false },
      visionEp.apiKey, visionEp.format
    );
    if (result.statusCode !== 200) {
      console.error(`[vision/openai] upstream ${result.statusCode}: ${result.body.slice(0, 200)}`);
      return '';
    }
    return JSON.parse(result.body).choices?.[0]?.message?.content || '';
  } catch (err) {
    console.error('[vision/openai] call failed:', err.message);
    return '';
  }
}

async function openaiProcessMessage(msg, visionEp) {
  if (!openaiHasImages(msg.content)) return msg;
  if (!visionEp) return msg; // no vision configured for this profile -> passthrough

  const textParts = [];
  const imageUrls = [];
  for (const part of msg.content) {
    if (part.type === 'text') textParts.push(part.text);
    else if (part.type === 'image_url') imageUrls.push(part.image_url.url);
  }

  const description = await openaiDescribeImages(textParts, imageUrls, visionEp);
  const newContent = [...textParts];
  newContent.push(description ? `[Image: ${description}]` : '[Image]');
  return { ...msg, content: newContent.join('\n') };
}

async function openaiProcessMessages(messages, visionEp) {
  const processed = [];
  for (const msg of messages) processed.push(await openaiProcessMessage(msg, visionEp));
  return processed;
}

async function handleOpenAI(body, headers) {
  const apiKey = extractApiKey(headers);
  if (!apiKey) return { statusCode: 401, body: JSON.stringify({ error: { message: 'Missing API key' } }) };

  const { profile, profileName, variant } = resolveProfile(body.model);
  if (!profile) {
    return {
      statusCode: 404,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { message: `Unknown model/profile "${body.model}". Available: ${Object.keys(CONFIG.profiles).join(', ')}` } }),
    };
  }

  const textEp = profile.text;
  const visionEp = profile.vision || null;
  const processedMessages = await openaiProcessMessages(body.messages || [], visionEp);

  const { messages: _m, model: _model, stream, ...rest } = body;
  const upstreamBody = {
    ...rest,
    messages: processedMessages,
    model: textEp.model,
    stream,
    ...(variant ? { reasoning_effort: variant } : {}),
  };

  if (stream) {
    return { mode: 'openai-stream', textEp, upstreamBody, requestedModel: body.model };
  }

  const result = await httpsRequest(textEp.host, textEp.basePath, '/chat/completions', upstreamBody, textEp.apiKey, textEp.format);
  if (result.statusCode === 200) {
    try {
      const resp = JSON.parse(result.body);
      resp.model = body.model;
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(resp) };
    } catch {}
  }
  return { statusCode: result.statusCode, headers: { 'Content-Type': 'application/json' }, body: result.body };
}

function pipeOpenAIStream(textEp, upstreamBody, res, requestedModel) {
  httpsStream(textEp.host, textEp.basePath, '/chat/completions', upstreamBody, textEp.apiKey, textEp.format).then((upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    if (!requestedModel) {
      upstreamRes.pipe(res);
      res.on('close', () => upstreamRes.destroy());
      return;
    }

    let buffer = '';
    upstreamRes.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ') && line !== 'data: [DONE]') {
          try {
            const parsed = JSON.parse(line.slice(6));
            parsed.model = requestedModel;
            res.write(`data: ${JSON.stringify(parsed)}\n\n`);
          } catch {
            res.write(line + '\n');
          }
        } else {
          res.write(line + '\n');
        }
      }
    });
    upstreamRes.on('end', () => { if (buffer) res.write(buffer); res.end(); });
    upstreamRes.on('error', (err) => {
      console.error('[openai-stream] error:', err.message);
      if (!res.writableEnded) res.end();
    });
    res.on('close', () => upstreamRes.destroy());
  }).catch((err) => {
    console.error('[openai-stream] init error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Upstream connection failed' } }));
    }
  });
}

// ═══════════════════════════════════════════════════════════════
// Anthropic 路径 (POST /v1/messages)
// ═══════════════════════════════════════════════════════════════

function anthropicHasImages(content) {
  return Array.isArray(content) && content.some((p) => p.type === 'image');
}

/** Ask the vision model (Anthropic format) to describe images. Returns text. */
async function anthropicDescribeImages(textParts, imageParts, visionEp) {
  const content = [];
  if (textParts.length > 0) {
    content.push({
      type: 'text',
      text: `User context: ${textParts.join('\n')}\n\nDescribe the image(s) in detail, including any text, code, diagrams, or visual elements.`,
    });
  } else {
    content.push({
      type: 'text',
      text: 'Describe this image in detail, especially any text, code, diagrams, or visual elements.',
    });
  }
  for (const img of imageParts) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.source.media_type || 'image/png', data: img.source.data },
    });
  }

  try {
    const result = await httpsRequest(
      visionEp.host, visionEp.basePath, '/messages',
      { model: visionEp.model, max_tokens: 4096, messages: [{ role: 'user', content }] },
      visionEp.apiKey, visionEp.format
    );
    if (result.statusCode !== 200) {
      console.error(`[vision/anthropic] upstream ${result.statusCode}: ${result.body.slice(0, 200)}`);
      return '';
    }
    const resp = JSON.parse(result.body);
    return resp.content?.map((p) => p.text).join('') || '';
  } catch (err) {
    console.error('[vision/anthropic] call failed:', err.message);
    return '';
  }
}

async function anthropicProcessMessage(msg, visionEp) {
  if (!anthropicHasImages(msg.content)) return msg;
  if (!visionEp) return msg; // no vision configured -> passthrough

  const textParts = [];
  const imageParts = [];
  for (const part of msg.content) {
    if (part.type === 'text') textParts.push(part.text);
    else if (part.type === 'image') imageParts.push(part);
  }

  const description = await anthropicDescribeImages(textParts, imageParts, visionEp);
  const newContent = textParts.map((t) => ({ type: 'text', text: t }));
  newContent.push({ type: 'text', text: description ? `[Image: ${description}]` : '[Image]' });
  return { ...msg, content: newContent };
}

async function anthropicProcessMessages(messages, visionEp) {
  const processed = [];
  for (const msg of messages) processed.push(await anthropicProcessMessage(msg, visionEp));
  return processed;
}

async function handleAnthropic(body, headers) {
  const apiKey = extractApiKey(headers);
  if (!apiKey) {
    return {
      statusCode: 401,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Missing API key' } }),
    };
  }

  const { profile, variant } = resolveProfile(body.model);
  if (!profile) {
    return {
      statusCode: 404,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Unknown model/profile "${body.model}". Available: ${Object.keys(CONFIG.profiles).join(', ')}` } }),
    };
  }

  const textEp = profile.text;
  const visionEp = profile.vision || null;
  const processedMessages = await anthropicProcessMessages(body.messages || [], visionEp);

  const upstreamBody = { ...body, messages: processedMessages, model: textEp.model };
  if (variant) upstreamBody.reasoning_effort = variant;

  if (body.stream) {
    return { mode: 'anthropic-stream', textEp, upstreamBody, requestedModel: body.model };
  }

  const result = await httpsRequest(textEp.host, textEp.basePath, '/messages', upstreamBody, textEp.apiKey, textEp.format);
  if (result.statusCode === 200) {
    try {
      const resp = JSON.parse(result.body);
      resp.model = body.model;
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(resp) };
    } catch {}
  }
  return { statusCode: result.statusCode, headers: { 'Content-Type': 'application/json' }, body: result.body };
}

function pipeAnthropicStream(textEp, upstreamBody, res, requestedModel) {
  httpsStream(textEp.host, textEp.basePath, '/messages', upstreamBody, textEp.apiKey, textEp.format).then((upstreamRes) => {
    if (upstreamRes.statusCode !== 200) {
      res.writeHead(upstreamRes.statusCode, { 'Content-Type': 'application/json' });
      upstreamRes.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    if (!requestedModel) {
      upstreamRes.pipe(res);
      res.on('close', () => upstreamRes.destroy());
      return;
    }

    let buffer = '';
    upstreamRes.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const parsed = JSON.parse(line.slice(6));
            if (parsed.model) parsed.model = requestedModel;
            res.write(`data: ${JSON.stringify(parsed)}\n\n`);
          } catch {
            res.write(line + '\n');
          }
        } else {
          res.write(line + '\n');
        }
      }
    });
    upstreamRes.on('end', () => { if (buffer) res.write(buffer); res.end(); });
    upstreamRes.on('error', (err) => {
      console.error('[anthropic-stream] error:', err.message);
      if (!res.writableEnded) res.end();
    });
    res.on('close', () => upstreamRes.destroy());
  }).catch((err) => {
    console.error('[anthropic-stream] error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream connection failed' } }));
    }
  });
}

// ─── HTTP 服务器 ──────────────────────────────────────────────

const server = http.createServer((req, res) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, anthropic-version, x-api-key');

  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  // POST /v1/chat/completions (OpenAI client -> OpenAI upstream)
  if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const result = await handleOpenAI(parsed, req.headers);
        if (result.mode === 'openai-stream') { pipeOpenAIStream(result.textEp, result.upstreamBody, res, result.requestedModel); return; }
        res.writeHead(result.statusCode, result.headers || { 'Content-Type': 'application/json' });
        res.end(result.body);
      } catch (err) {
        console.error('[openai] error:', err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
    return;
  }

  // POST /v1/messages (Anthropic client -> Anthropic upstream)
  if (req.method === 'POST' && req.url.startsWith('/v1/messages')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const result = await handleAnthropic(parsed, req.headers);
        if (result.mode === 'anthropic-stream') { pipeAnthropicStream(result.textEp, result.upstreamBody, res, result.requestedModel); return; }
        res.writeHead(result.statusCode, result.headers || { 'Content-Type': 'application/json' });
        res.end(result.body);
      } catch (err) {
        console.error('[anthropic] error:', err.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: err.message } }));
      }
    });
    return;
  }

  // GET /health
  if (req.method === 'GET' && ['/', '/health'].includes(req.url)) {
    const profileSummary = Object.entries(CONFIG.profiles).map(([name, p]) => ({
      name,
      textFormat: p.text.format,
      textModel: p.text.model,
      textHost: p.text.host,
      hasVision: !!p.vision,
      visionModel: p.vision?.model || null,
      isDefault: name === CONFIG.defaultProfile,
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      proxy: 'vision-router',
      port: PORT,
      supportedApis: ['openai', 'anthropic'],
      defaultProfile: CONFIG.defaultProfile || null,
      profiles: profileSummary,
    }));
    return;
  }

  res.writeHead(404); res.end();
});

server.listen(PORT, '127.0.0.1', () => {
  const names = Object.keys(CONFIG.profiles);
  console.log(`🚀 VisionRouter proxy running on http://127.0.0.1:${PORT}`);
  console.log(`   Config:   ${CONFIG_PATH}`);
  console.log(`   Profiles: ${names.join(', ')}`);
  console.log(`   OpenAI:    POST /v1/chat/completions`);
  console.log(`   Anthropic: POST /v1/messages`);
});

process.on('SIGINT', () => { console.log('\nShutting down...'); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));
