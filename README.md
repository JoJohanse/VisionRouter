# VisionRouter

为**任意纯文本模型**提供视觉能力。本地代理检测请求中的图片，调用一个（可以来自不同供应商的）视觉模型把图片描述成文字，再把描述替换原图后转发给你的主力文本模型——纯文本模型从此也能"看懂"图片。

[English](README.en.md)

## 背景

很多强悍的模型是**纯文本**的（不支持图片输入）。当你想在编码助手 / 聊天客户端里给它们发截图、设计图、报错图时，就直接卡住了。

**方案**：一个本地代理拦在客户端和上游模型之间。它把图片先丢给一个真正能看图的视觉模型，拿到文字描述后，把图片替换成文字，再以原格式转发给纯文本模型。视觉模型和文本模型可以来自**完全不同的供应商**。

```
你的 AI 客户端 → localhost:3456 (代理)
  ├─ 检测到图片？
  │    └─ 是 → 调用 视觉模型 生成文字描述 → 用文字替换图片
  └─ 以原格式转发给 文本模型
  → 返回结果
```

## 架构

两条**完全独立、同格式直通**的路径（代理不做 OpenAI ↔ Anthropic 跨格式转换）：

| 路径 | 入口端点 | 客户端示例 | 上游格式 |
|------|----------|-----------|----------|
| OpenAI 路径 | `POST /v1/chat/completions` | OpenCode / 任意 OpenAI 兼容客户端 | OpenAI |
| Anthropic 路径 | `POST /v1/messages` | Claude Code | Anthropic |

> 视觉调用是代理**内部**发起的，用 profile 里 `vision.format` 指定的格式，与客户端入口格式无关。

## 配置：多 Profile

所有供应商/模型信息集中在 `config.json`（**含密钥，已被 .gitignore 忽略**）。一个 config 可以定义多个 **profile**，客户端通过**模型名 = profile 名**来选择用哪一对（文本+视觉）模型。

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
      "vision": {                 // 可省略；省略则该 profile 不处理图片，请求原样透传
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

- **`text`**：你的主力（纯文本）模型，客户端的请求最终转发到这里。
- **`vision`**：可选。用于描述图片的视觉模型，可以与 `text` 不同供应商 / 不同格式。
- **profile 名**：客户端调用时填的 `model` 字段。找不到时回退到 `defaultProfile`。
- **推理深度**：在模型名后加 `-low` / `-medium` / `-high` 后缀（如 `deepseek-high`），代理会剥掉后缀并透传 `reasoning_effort`。

## 安装

### 前置条件
- Node.js v18+

### 交互式安装（Windows PowerShell）

```powershell
git clone https://github.com/JoJohanse/VisionRouter.git
cd VisionRouter
.\setup.ps1
```

脚本会引导你逐个创建 profile（填写文本/视觉模型的 host、basePath、key、model、format），写入 `~/.config/vision-router/config.json`，并复制代理文件。完成后会做一次启动自检。

### 手动配置（任意平台）

1. 复制模板：`cp proxy/config.example.json proxy/config.json`
2. 编辑 `proxy/config.json`，填入你的供应商信息
3. 启动：`node proxy/server.js`（或 `npm start`）

## 在 AI 客户端中使用

设置完成后，代理对外暴露：

| 端点 | 用途 |
|------|------|
| `http://127.0.0.1:3456/v1/chat/completions` | OpenAI 兼容客户端 |
| `http://127.0.0.1:3456/v1/messages` | Anthropic 兼容客户端 |
| `http://127.0.0.1:3456/health` | 状态与 profile 列表 |

**通用要点**：把客户端的 Base URL 指向代理，`model` 填 profile 名，`api key` 填任意非空值（真实密钥在 config.json 里）。

### OpenAI 兼容客户端（OpenCode 等）
```
Base URL: http://127.0.0.1:3456/v1
Model:    <profile-name>      # 例如 deepseek
API Key:  anything
```

### Claude Code（Anthropic 格式）
```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:3456"
$env:ANTHROPIC_AUTH_TOKEN = "anything"
claude
```
并在 `~/.claude/settings.json` 的 `env` 里把别名映射到 profile 名（例如把 sonnet 映射到你的 profile）。

## 启动方式

| 方式 | 命令 |
|------|------|
| MCP（推荐） | 在任意 MCP 客户端注册 `proxy/mcp-launcher.js`，代理随客户端自动启停 |
| 手动 | `proxy/start.ps1`（start / stop / status）或 `node proxy/server.js` / `npm start` |

### 注册为 MCP 服务器（示例）

```jsonc
// ~/.claude.json 的 mcpServers，或对应客户端的 MCP 配置
{
  "mcpServers": {
    "vision-router": {
      "type": "stdio",
      "command": "node",
      "args": ["C:\\path\\to\\proxy\\mcp-launcher.js"]
    }
  }
}
```

## 故障排除

```powershell
# 检查代理状态与 profile 列表
curl http://127.0.0.1:3456/health

# 端口占用
netstat -ano | findstr :3456

# 手动启动看日志
node proxy/server.js
```

**图片未处理？**
- 确认该 profile 配置了 `vision` 块（没有 vision 块的 profile 会原样透传，不做图片描述）。
- 看代理启动日志里的 `[vision/...]` 行是否有上游报错。

**模型/profile 未识别？**
- 客户端 `model` 名必须是 profile 名；不对时 `GET /health` 会列出所有可用 profile。
- 找不到时会回退到 `defaultProfile`。

**格式不匹配？**
- 代理是同格式直通：OpenAI 入口对应 OpenAI 上游，Anthropic 入口对应 Anthropic 上游。`text.format` 必须与客户端入口格式一致。

## 项目结构

```
VisionRouter/
├── setup.ps1                  # 交互式配置生成器（生成 config.json + 安装）
├── package.json
├── README.md / README.en.md
├── CLAUDE.md
└── proxy/
    ├── server.js              # 代理服务器（OpenAI / Anthropic 双路径）
    ├── mcp-launcher.js        # 通用 MCP 生命周期管理
    ├── start.ps1              # 手动 start/stop/status
    ├── config.example.json    # 配置模板（可手动复制为 config.json）
    └── config.json            # 实际配置（含密钥，被 .gitignore 忽略）
```

## License

MITNC-1.0 (MIT + NO CLAUDE) — see [LICENSE](LICENSE).
