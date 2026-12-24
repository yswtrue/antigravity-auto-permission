# Antigravity Auto Permission

Antigravity 原生插件：在 `PreToolUse` 阶段拦截工具调用并交由自定义 AI 模型（或 Antigravity 内置模型）进行风险评估——低风险自动放行并附带临时授权，高风险默认强制弹窗确认（也可配置为自动拒绝），并提供侧边栏原生图形控制面板 **「AI 审批设置」**。

---

## 核心功能

### 1. 多模型供应商（含 Antigravity 内置模型）
| 供应商 (`provider`) | 说明 | 是否需要 API Key |
| :--- | :--- | :--- |
| **`antigravity`** | 直接复用当前 Antigravity 账号额度（通过 `agy` CLI），支持动态读取可用模型下拉列表，默认推荐 `gemini-4-hydrogen-low` | 免 Key |
| **`openai_compatible`** | 兼容 OpenAI / DeepSeek / OpenRouter 等 `/chat/completions` 接口 | 需要（或环境变量） |
| **`gemini`** | Google Gemini REST API（`generateContent`） | 需要（或环境变量） |
| **`anthropic`** | Anthropic Messages API（`/v1/messages`） | 需要（或环境变量） |
| **`ollama`** | 本地 Ollama 服务（`/api/chat`） | 免 Key |

* 尚未配置模型或 API Key 时，Hook 自动安全透传（`allow`），不会在初次安装时卡住工作。
* **全部 5 类供应商均支持自动拉取可用模型列表**：在「模型配置」面板中打开/切换供应商或填写 `Base URL` / `API Key` 后，自动调用对应接口（`GET /models`、`generateContent` 模型过滤、`GET /v1/models`、`GET /api/tags`、`agy models`），并提供实时关键词筛选与下拉选择。

### 2. 全工具支持与细粒度范围控制
* `hooks.json` 使用 `matcher: "*"` 覆盖所有工具调用。
* 支持两种模式：**按分类勾选**（`terminal` / `files` / `mcp` / `web_browser` / `other`）或一键 **全部工具 (`all`)**。
* 支持通配符 `includeTools` / `excludeTools`（优先级：`excludeTools` → `includeTools` → `mode`）。针对 `call_mcp_tool`，可同时按 `<ServerName>/<ToolName>` 和 `<ServerName>_<ToolName>` 匹配。
* 插件自身控制工具（`antigravity-auto-permission_*` 及 `antigravity-auto-permission_ui`）始终强制排除，防止死锁或递归调用。

### 3. 风险分级处置策略
* **低风险 (`low`)**：默认 `auto_approve`（返回 `allow` + 对应 `permissionOverrides`，如 `command(...)`、`read_file(...)`、`write_file(...)`、`mcp(server/tool)`、`read_url(...)`、`execute_url(...)`）。
* **中风险 (`medium`)**：默认 `ask`（可切换 `force_ask` / `auto_approve` / `deny`）。
* **高风险 (`high`)**：默认 **`force_ask`（强制弹窗确认，忽略已有 Allow 缓存）**，可切换为 **`deny`（自动拒绝）** 或 `ask`。
* **模型超时 / 异常兜底**：默认回退 `ask`（可切换 `force_ask` / `deny` / `pass_through`）。

### 4. 本地快路径（零延迟免调 AI）
1. **硬性高危正则黑名单**（最高优先级）：默认拦截 `rm -rf /`、`mkfs.`、`dd if=...of=/dev/`、fork bomb、`chmod -R 777 /` 等命令，直接判定为 `high`。
2. **只读安全工具 / 命令快路径**：`list_dir`、`find_by_name`、`grep_search`、`view_file_outline`、`command_status` 及无管道/重定向/拼接的只读命令（`git status/diff/log`、`ls`、`pwd`、`cat` 等）直接判定为 `low`。
3. **工作区内安全文件读写免调 AI**（默认开启）：基于 `workspacePaths` / `cwd` 并通过逐级 `realpathSync` 校验（防同前缀兄弟目录与软链接逃逸），工作区内的非删除读写直接放行；自动排除 `delete_file` 以及 `.git`、`.agents`、`.agent`、`_agents`、`_agent`、`.gemini`、`.vscode`、`.ssh`、`.env` / `.env.*`、`*.pem` / `*.key` / `*.p12` / `*.pfx`、`id_rsa` / `id_ed25519` / `id_ecdsa` / `id_dsa` 等敏感路径。
4. **自定义安全正则 (`extraSafePatterns`)**：用户可按需补充高频安全命令（如 `^npm test$`、`^pytest(?:\s|$)`）。

### 5. 两层性能加速
1. **常驻且隔离的 `agy` 评审进程（零 MCP / 零插件启动）**：
   * 由插件的常驻 MCP Server 托管 `agy --agent permission-reviewer --input-format stream-json --output-format stream-json --model <id> --disable-slash-commands` 子进程，通过私有 Unix Socket（`$PLUGIN_DATA/agy-worker.sock`，权限 `0600`）与 `PreToolUse` Hook 通信。
   * **隔离运行时（`$PLUGIN_DATA/agy-isolated-home`）**：由于 `agy` 目前无原生 `--no-mcp` / `--no-plugins` 参数，启动常驻 Worker 或冷启动回退 `agy -p` 时会自动准备隔离的 `HOME` 与 `cwd`，写入空的 `.gemini/config/mcp_config.json`、`.gemini/config/hooks.json`、空 `plugins/` 目录以及极简无工具自定义 Agent（`permission-reviewer.md`，`excludeDefaultComponents: true`、`tools: []`），仅软链真实 `~/.gemini/{antigravity,antigravity-cli,antigravity-unified-session}` 以保留登录态（macOS 同步软链 `Library`，Linux 保留 `XDG_*`）。不启动任何外部 MCP Server 或插件，也不再递归拉起自身；输入 Token 从 ~20,104 大幅降至 ~446（下降约 97.8%）。
   * 支持启动/保存后后台预热、首轮发送完整策略后续复用 Prompt Cache、FIFO 串行队列、按轮数自动轮换（默认 15 轮，可配 `5–50`）与 10 分钟空闲自动回收。
   * Socket 不可用时无缝回退隔离冷启动 `agy -p`。
2. **低风险结果本地缓存**：
   * **仅缓存 `low` 风险判定结果**（`medium` / `high` 与异常结果绝不缓存），以 `provider + model + customInstructions + toolName + cwd + args` 的 SHA-256 为键存入 `$PLUGIN_DATA/review-cache.json`（权限 `0600`，默认 TTL `600s`，上限 `200` 条）。
   * 重复低风险调用毫秒级命中（`source: "cache_hit"`）。

### 6. 插件自动更新提示与一键更新
* **零 Token 启动提示**（`hooks/session-start.mjs`）：每次新会话启动时每 24 小时检查一次 npm `latest` 版本，若有新版本仅通过 `metadata.user_markdown` 向用户展示提示（不消耗模型 Token）。
* **控制面板一键更新**：面板顶部显示当前版本号、**「检查更新」**按钮；发现新版本时展示更新横幅与 **「一键更新插件」** 按钮（支持查看 Release 说明）。
* **安全校验**：下载 npm tarball 时强制校验证书源（同 origin）与 **SHA-512 `integrity`**（或 SHA-1 `shasum`），解压校验 `plugin.json` 后调用 `agy plugin uninstall` + `agy plugin install` 完成升级。
* 可在「模型配置 → 性能加速与缓存」中随时开关「启动会话时自动检查更新」与「弹窗询问/拦截时发送系统桌面通知」。

### 7. 弹窗询问/拦截桌面通知
* 因 Antigravity 当前内置授权弹窗卡片暂不展示 `PreToolUse` 返回的 `reason` 字段（仅显示工具目标如 `figma_figma/use_figma`），插件在判定 `ask` / `force_ask` / `deny` 时会通过 `lib/notify.mjs` 发送一条非阻塞系统桌面通知（Linux 支持 `notify-send` / `busctl` / `gdbus`，macOS 支持 `osascript`），实时显示风险等级、目标工具与 AI 判断理由。
* 「审核日志」页顶部也会高亮展示最近一次询问/拦截的完整理由。

### 8. 原生 MCP App 图形控制面板（「AI 审批设置」）
* 同时注册右侧辅助栏（`aux_pane`）和左侧边栏（`global`）入口，跟随亮/暗主题，零外部 CDN 依赖。
* 内含 4 个标签页：
  * **模型配置**：总开关、供应商预设（含 Antigravity 内置模型动态下拉）、API Key / 环境变量、性能加速与缓存控制、实时常驻进程状态、重启进程 / 清空缓存、连通性测试。
  * **工具与策略**：工具范围模式、分类开关、通配符纳入/排除、低/中/高风险及超时兜底策略、快路径开关与正则、自定义审核指令。
  * **模拟测试**：Dry-run 输入任意工具名、`cwd` 与参数 JSON，预览范围判定、风险等级、理由及最终 `PreToolUse` 输出（不实际执行工具）。
  * **审核日志**：展示最近审核记录（工具、风险、决策、来源 `fast_path_*` / `cache_hit` / `ai_model_warm` / `ai_model`、耗时、理由），支持刷新与清空。

---

## 执行流程与权限优先级

因为 Antigravity 当前只提供 `PreToolUse`（工具执行前）钩子，真实顺序是 **先过插件，再进内置权限引擎**：

```text
Agent 发起工具调用
  │
  ▼
① 本插件 PreToolUse Hook
  ├─ 总开关关闭 / 不在审核范围内 / 排除名单 → 直接 allow（不调 AI）
  ├─ 本地快路径（硬性高危正则 / 只读 / 工作区内安全文件）→ 即时返回
  ├─ 低风险本地缓存命中 → <5ms 返回 allow + permissionOverrides
  └─ 调用审核模型（热态 agy Worker / 冷启动 agy / HTTP API / Ollama）
       → 映射为 allow(+permissionOverrides) / ask / force_ask / deny
  │
  ▼
② Antigravity 内置权限引擎（Deny > Ask > Allow + 沙箱 + Auto 预设）
```

* **能覆盖原本会弹的 `Ask`**：判为低风险时通过 `allow + permissionOverrides` 跳过确认弹窗。
* **无法绕过硬性 `Deny`**：用户或组织配置的拒绝规则、以及其他安全插件（如 `context-mode`）返回的 `deny` 始终生效。
* **可比内置更严格**：即使以前点过 Always Allow，高危操作返回 `force_ask` 或 `deny` 仍会强制弹窗或直接拦截。

---

## 安全设计

* **控制面与对话隔离**：`guard_get_state`、`guard_save_config`、`guard_list_models`、`guard_list_agy_models`、`guard_test_model`、`guard_simulate_tool`、`guard_clear_logs`、`guard_clear_cache`、`guard_restart_worker`、`guard_check_update`、`guard_apply_update` 均声明 `visibility: ["app"]`，主对话 Agent 不可见也无法篡改配置。
* **凭证与数据权限**：`config.json`、`audit.jsonl`、`review-cache.json`、`agy-worker.sock` 均以 `0600` 权限存放在 `0700` 的 `$PLUGIN_DATA` 目录中，API Key 在 UI 和工具返回中始终脱敏。
* **防递归保护**：调用 `agy` 子进程时注入 `AI_PERMISSION_GUARD_INTERNAL=1`，Hook 入口检测到后立即放行。
* **防提示词注入**：系统提示词明确要求审核模型仅评估结构化工具名与参数，将所有参数字符串视为不可信数据。

---

## 快速安装

### 方式一：通过 npm 一键安装（发布到 npm 后）
```bash
npx antigravity-auto-permission install
```

其他 CLI 命令：
```bash
npx antigravity-auto-permission uninstall
npx antigravity-auto-permission validate
npx antigravity-auto-permission path
```

### 方式二：从 GitHub 源码构建安装
```bash
git clone https://github.com/yswtrue/antigravity-auto-permission.git
cd antigravity-auto-permission
npm install
npm run build
npm test
agy plugin validate . --strict
agy plugin install .
```

如已安装旧版本，先卸载再安装：
```bash
agy plugin uninstall antigravity-auto-permission && agy plugin install .
```

---

## 自动打包与 npm 发布（GitHub Actions）

仓库已内置两个工作流：
* [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：每次 `push` / `pull_request` 到 `main` 时自动执行 `npm ci` → `npm run build` → `npm test` → `npm pack --dry-run`。
* [`.github/workflows/release.yml`](.github/workflows/release.yml)：推送版本标签 `v*` 时自动打包 `*.tgz`、创建 GitHub Release 并附带产物，然后通过 **npm Trusted Publishing (OIDC)** 免 Token 执行 `npm publish --provenance --access public`（打包产物零运行时依赖，不包含 `node_modules/`）。

### 首次开启 npm Trusted Publishing (OIDC)
1. **首次引导发布（仅一次）**：由于 npm 要求包先存在才能绑定 Trusted Publisher，先在本机执行：
   ```bash
   npm login
   npm publish --access public
   ```
2. **绑定 Trusted Publisher**：打开 [npmjs.com](https://www.npmjs.com/) 对应包页面 → **Settings → Trusted Publisher → GitHub Actions**，填入：
   * **Organization or user**：`yswtrue`
   * **Repository**：`antigravity-auto-permission`
   * **Workflow filename**：`release.yml`
3. **后续全自动发布**：可删除 GitHub 仓库里不再需要的 `NPM_TOKEN` Secret，以后每次发版只需：
   ```bash
   npm version patch   # 或 minor / major
   git push origin main --tags
   ```

---

## 目录结构

```text
antigravity-auto-permission/
├── .github/workflows/      # CI 校验与 Tag 自动打包发布 npm
├── bin/
│   └── cli.mjs             # npx 一键安装 / 卸载 / 校验 CLI
├── plugin.json             # 插件清单
├── hooks.json              # PreToolUse 全局钩子 (matcher: "*", timeout: 60s)
├── mcp_config.json         # MCP App 控制面板服务注册
├── assets/logo.svg         # 插件图标
├── hooks/
│   ├── pre-tool-use.mjs    # PreToolUse 审批入口（零 npm 依赖）
│   └── session-start.mjs   # SessionStart 更新检查提示（零 Token）
├── lib/
│   ├── storage.mjs         # 配置/日志/低风险缓存持久化（0600 原子写入）
│   ├── matcher.mjs         # 工具分类、通配符过滤、快路径与工作区安全边界
│   ├── overrides.mjs       # Antigravity permissionOverrides 构建与决策映射
│   ├── reviewer.mjs        # 多供应商模型调用、内置模型列表解析与评估管道
│   ├── agy-worker.mjs      # 常驻 agy stream-json Worker 与 Unix Socket 通信
│   ├── notify.mjs          # 询问/拦截时非阻塞桌面通知（显示 AI 风险理由）
│   └── updater.mjs         # npm 版本检查、SHA-512 校验与一键更新安装
├── server/
│   ├── server.mjs          # MCP Server 源码
│   ├── server.cjs          # esbuild 打包后的零依赖单文件服务端
│   └── ui.html             # esbuild 打包后的单文件控制面板 UI
├── ui-src/
│   ├── template.html       # 面板 HTML/CSS 模板
│   └── app.js              # 面板交互逻辑（@modelcontextprotocol/ext-apps）
├── scripts/
│   ├── build.mjs           # 构建 ui.html 与 server.cjs（含 JS 语法校验）
│   └── verify.mjs          # 21 项端到端验证测试
└── LICENSE                 # MIT License
```

---

## 日常使用建议

* **零配置省心用法**：选 **「Antigravity 内置模型」** 预设（`gemini-4-hydrogen-low`），保持 **常驻 `agy` 进程**、**工作区内文件免调 AI** 和 **低风险缓存** 全部开启，并优先只勾选最常弹窗的工具类别（如 `terminal` + `mcp`）。
* **极致低延迟用法（0.5–1.5s）**：填入轻量直连 API（如 Gemini Flash / OpenAI 兼容小模型）或本地 Ollama（`qwen2.5:3b`）。
* **高频命令提速**：将日常安全命令正则加入 `extraSafePatterns`（例如 `^npm (test|run build)$`、`^cargo (check|test)$`）。

## License

[MIT](LICENSE)
