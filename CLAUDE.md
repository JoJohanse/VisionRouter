# VisionRouter

A local vision proxy: gives any text-only model the ability to "see" images by
describing them via a (possibly different) vision model, then forwarding the
text-only request to the main model — in the original API format.

## What this repo is

- A zero-dependency Node.js HTTP proxy (`proxy/server.js`).
- An MCP launcher that manages the proxy lifecycle (`proxy/mcp-launcher.js`).
- An interactive PowerShell setup that generates `config.json` (`setup.ps1`).
- A manual start/stop/status helper (`proxy/start.ps1`).

## How it works

Two fully independent, same-format passthrough paths (no OpenAI ↔ Anthropic
cross-format conversion):

```
OpenAI client     → POST /v1/chat/completions  → OpenAI upstream (profile.text)
Anthropic client  → POST /v1/messages          → Anthropic upstream (profile.text)
```

For either path, when a request contains images:
1. The proxy calls `profile.vision` to get a text description of the images.
2. It replaces the images with the description.
3. It forwards the now text-only request to `profile.text`.

The vision call is internal and uses `profile.vision.format`, independent of the
client's entry format.

## Configuration model

All vendor/model info lives in `config.json` (next to `server.js`, or via
`--config`). See `proxy/config.example.json`. One config holds multiple
"profiles"; the client picks one via `model = <profile-name>`. Each profile has
a required `text` block and an optional `vision` block, each declaring
`format` / `host` / `basePath` / `apiKey` / `model`.

## Working in this codebase

- **No build step, no runtime deps** — pure Node.js stdlib. Test with `node`.
- The proxy validates config on startup and exits with a clear message if invalid.
- `GET /health` returns the profile list — useful for verifying config loads.
- Keep the OpenAI and Anthropic paths independent (mirrored structure). Do not
  introduce shared cross-format conversion.
- Secrets go only in `config.json`, which is gitignored. Never hardcode keys.

## Running

```bash
node proxy/server.js                  # start the proxy
node proxy/server.js --config X.json  # start with a specific config
node proxy/mcp-launcher.js            # run as an MCP server
```

`config.json` is required; if missing the proxy prints how to create one from
`config.example.json`.
