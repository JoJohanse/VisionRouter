# VisionRouter

Give **any text-only model** the ability to see. A local proxy detects images in requests, asks a (possibly different) vision model to describe them as text, replaces the images with those descriptions, then forwards the now text-only request to your main text model — in the original API format.

[中文](README.md)

## Background

Many powerful models are **text-only** (no image input). When you want to send a screenshot, design, or error image to them inside a coding assistant or chat client, you're stuck.

**Solution**: a local proxy sits between the client and the upstream model. It first sends the image to a real vision-capable model to get a text description, replaces the image with that text, then forwards the request to the text model in the original format. The vision and text models can come from **completely different vendors**.

```
Your AI client → localhost:3456 (proxy)
  ├─ Image detected?
  │    └─ yes → call the vision model for a text description → replace the image with text
  └─ Forward to the text model (in the original format)
  → Return the result
```

## Architecture

Two **fully independent, same-format passthrough** paths (the proxy does no OpenAI ↔ Anthropic cross-format conversion):

| Path | Entry endpoint | Client example | Upstream format |
|------|----------------|----------------|-----------------|
| OpenAI path | `POST /v1/chat/completions` | OpenCode / any OpenAI-compatible client | OpenAI |
| Anthropic path | `POST /v1/messages` | Claude Code | Anthropic |

> The vision call is made **internally** by the proxy using the `vision.format` declared in the profile, independent of the client's entry format.

## Configuration: multiple profiles

All vendor/model information lives in `config.json` (**contains secrets, ignored by .gitignore**). One config can define multiple **profiles**, and the client selects a (text + vision) pair via **model name = profile name**.

```jsonc
{
  "port": 3456,
  "defaultProfile": "deepseek",
  "profiles": {
    "deepseek": {
      "text": {
        "format": "openai",
        "host": "api.deepseek.com",
        "basePath": "/v1",
        "apiKey": "sk-xxx",
        "model": "deepseek-chat"
      },
      "vision": {                 // optional; if omitted, this profile won't process images and passes requests through
        "format": "openai",
        "host": "dashscope.aliyuncs.com",
        "basePath": "/compatible-mode/v1",
        "apiKey": "sk-yyy",
        "model": "qwen-vl-max"
      }
    }
  }
}
```

- **`text`**: your main (text-only) model. Client requests are ultimately forwarded here.
- **`vision`**: optional. The vision model used to describe images; may be a different vendor / format than `text`.
- **profile name**: the `model` field the client sends. Falls back to `defaultProfile` if not found.
- **Reasoning effort**: append `-low` / `-medium` / `-high` to the model name (e.g. `deepseek-high`); the proxy strips the suffix and passes `reasoning_effort` through.

## Installation

### Prerequisites
- Node.js v18+

### Interactive setup (Windows PowerShell)

```powershell
git clone https://github.com/JoJohanse/VisionRouter.git
cd VisionRouter
.\setup.ps1
```

The script walks you through creating profiles (enter host/basePath/key/model/format for text and vision), writes `~/.config/vision-router/config.json`, and copies the proxy files. It runs a startup self-check at the end.

### Manual configuration (any platform)

1. Copy the template: `cp proxy/config.example.json proxy/config.json`
2. Edit `proxy/config.json` with your vendor info
3. Start: `node proxy/server.js` (or `npm start`)

## Using it in your AI client

After setup the proxy exposes:

| Endpoint | Purpose |
|----------|---------|
| `http://127.0.0.1:3456/v1/chat/completions` | OpenAI-compatible clients |
| `http://127.0.0.1:3456/v1/messages` | Anthropic-compatible clients |
| `http://127.0.0.1:3456/health` | status + profile list |

**General rule**: point the client's Base URL at the proxy, set `model` to the profile name, and set the `api key` to any non-empty value (the real keys live in config.json).

### OpenAI-compatible clients (OpenCode, etc.)
```
Base URL: http://127.0.0.1:3456/v1
Model:    <profile-name>      # e.g. deepseek
API Key:  anything
```

### Claude Code (Anthropic format)
```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:3456"
$env:ANTHROPIC_AUTH_TOKEN = "anything"
claude
```
Then map aliases to profile names in `~/.claude/settings.json` `env` (e.g. map `sonnet` to your profile).

## How to start

| Method | Command |
|--------|---------|
| MCP (recommended) | register `proxy/mcp-launcher.js` as an MCP server in any MCP client; the proxy starts/stops with the client |
| Manual | `proxy/start.ps1` (start / stop / status), or `node proxy/server.js` / `npm start` |

### Register as an MCP server (example)

```jsonc
// mcpServers in ~/.claude.json, or your client's MCP config
{
  "mcpServers": {
    "vision-router": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/proxy/mcp-launcher.js"]
    }
  }
}
```

## Troubleshooting

```powershell
# Proxy status + profile list
curl http://127.0.0.1:3456/health

# Port in use
netstat -ano | findstr :3456

# Start manually to see logs
node proxy/server.js
```

**Images not processed?**
- Make sure the profile has a `vision` block (profiles without one pass requests through without describing images).
- Check the `[vision/...]` lines in the proxy log for upstream errors.

**Model/profile not recognized?**
- The client `model` name must be a profile name; `GET /health` lists all available profiles.
- Unknown names fall back to `defaultProfile`.

**Format mismatch?**
- The proxy is same-format passthrough: an OpenAI entry expects an OpenAI upstream, an Anthropic entry expects an Anthropic upstream. `text.format` must match the client's entry format.

## Project structure

```
VisionRouter/
├── setup.ps1                  # interactive config generator (writes config.json + installs)
├── package.json
├── README.md / README.en.md
├── CLAUDE.md
└── proxy/
    ├── server.js              # proxy server (OpenAI / Anthropic dual path)
    ├── mcp-launcher.js        # generic MCP lifecycle manager
    ├── start.ps1              # manual start/stop/status
    ├── config.example.json    # config template (copy to config.json to edit)
    └── config.json            # actual config (secrets, ignored by .gitignore)
```

## License

MITNC-1.0 (MIT + NO CLAUDE) — see [LICENSE](LICENSE).
