import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  clearAuditLogs,
  clearReviewCache,
  getAuditLogPath,
  getConfigPath,
  getReviewCacheStats,
  loadConfig,
  maskConfig,
  readAuditLogs,
  resolveDataDir,
  saveConfig,
} from "../lib/storage.mjs";
import {
  callReviewerModel,
  evaluateToolCall,
  listAntigravityModels,
  listProviderModels,
  resolveAgyExecutable,
} from "../lib/reviewer.mjs";
import { shouldReviewTool } from "../lib/matcher.mjs";
import {
  AgyWorkerManager,
  startWorkerSocketServer,
} from "../lib/agy-worker.mjs";
import {
  DEFAULT_REGISTRY,
  applyUpdate,
  checkForUpdate,
  getCurrentVersion,
} from "../lib/updater.mjs";

const APP_URI = "ui://antigravity-auto-permission/control-panel.html";
const APP_MIME = "text/html;profile=mcp-app";

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "AI 审批设置" },
      { type: "global", title: "AI 审批设置" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

function getServerDir() {
  if (typeof __dirname !== "undefined") {
    return __dirname;
  }
  return path.dirname(path.resolve(process.argv[1] || "."));
}

function readUiHtml() {
  const override = (process.env.GUARD_APP_HTML || "").trim();
  const htmlPath = override || path.join(getServerDir(), "ui.html");
  return fs.readFileSync(htmlPath, "utf8");
}

function resolveAgyBin(cfg) {
  const b = String(cfg?.baseUrl || "").trim();
  const raw = b && !b.startsWith("http://") && !b.startsWith("https://") ? b : "agy";
  return resolveAgyExecutable(raw, process.env);
}

function maybePrewarmWorker(workerManager, cfg) {
  if (process.env.AI_PERMISSION_GUARD_INTERNAL === "1") {
    return;
  }
  if (
    cfg?.enabled &&
    cfg?.provider === "antigravity" &&
    cfg?.model &&
    cfg?.performance?.persistentAgyWorker !== false &&
    cfg?.performance?.prewarmAgyWorker !== false
  ) {
    workerManager
      .prewarm({
        agyBin: resolveAgyBin(cfg),
        model: cfg.model,
        customInstructions: cfg.customInstructions || "",
        maxTurnsPerSession: cfg.performance?.maxTurnsPerSession || 15,
      })
      .catch(() => {});
  }
}

function buildState(dataDir, workerManager, pluginRoot, logLimit = 50) {
  const config = loadConfig(dataDir);
  return {
    config: maskConfig(config),
    logs: readAuditLogs(dataDir, logLimit),
    currentVersion: getCurrentVersion(pluginRoot),
    workerStatus: workerManager ? workerManager.getStatus() : null,
    cacheStats: getReviewCacheStats(dataDir),
    meta: {
      dataDir,
      configPath: getConfigPath(dataDir),
      auditLogPath: getAuditLogPath(dataDir),
    },
  };
}

function summarizeState(state) {
  const c = state.config;
  const scopeDesc =
    c.toolScope.mode === "all"
      ? "全部工具"
      : Object.entries(c.toolScope.categories)
          .filter(([, v]) => v)
          .map(([k]) => k)
          .join(", ") || "无";
  const keyStatus =
    c.provider === "antigravity"
      ? "Antigravity 内置账号"
      : c.hasApiKey
        ? "已配置 Key"
        : c.hasEnvApiKey
          ? `环境变量 ${c.apiKeyEnvVar}`
          : c.provider === "ollama"
            ? "本地免 Key"
            : "未配置 Key";
  return [
    `Antigravity Auto Permission 当前状态：${c.enabled ? "已开启" : "已暂停"}`,
    `模型：${c.provider} / ${c.model || "(未填)"} (${keyStatus})`,
    `审核范围：${scopeDesc}`,
    `高风险动作：${c.policies.highRiskAction}；低风险：${c.policies.lowRiskAction}；中风险：${c.policies.mediumRiskAction}`,
    `最近记录数：${state.logs.length}`,
  ].join("\n");
}

const PROVIDER_SCHEMA = z.enum([
  "antigravity",
  "openai_compatible",
  "gemini",
  "anthropic",
  "ollama",
]);

const ACTION_SCHEMA = z.enum([
  "auto_approve",
  "allow_without_override",
  "pass_through",
  "ask",
  "force_ask",
  "deny",
]);

const CONFIG_PATCH_SCHEMA = {
  enabled: z.boolean().optional(),
  provider: PROVIDER_SCHEMA.optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional(),
  apiKeyEnvVar: z.string().optional(),
  model: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(60000).optional(),
  customInstructions: z.string().max(4000).optional(),
  toolScope: z
    .object({
      mode: z.enum(["categories", "all"]).optional(),
      categories: z
        .object({
          terminal: z.boolean().optional(),
          files: z.boolean().optional(),
          mcp: z.boolean().optional(),
          web_browser: z.boolean().optional(),
          other: z.boolean().optional(),
        })
        .optional(),
      includeTools: z.array(z.string()).optional(),
      excludeTools: z.array(z.string()).optional(),
    })
    .optional(),
  policies: z
    .object({
      lowRiskAction: ACTION_SCHEMA.optional(),
      mediumRiskAction: ACTION_SCHEMA.optional(),
      highRiskAction: ACTION_SCHEMA.optional(),
      onErrorOrTimeout: ACTION_SCHEMA.optional(),
    })
    .optional(),
  fastPath: z
    .object({
      enabled: z.boolean().optional(),
      allowSafeReadOnly: z.boolean().optional(),
      allowWorkspaceFiles: z.boolean().optional(),
      extraSafePatterns: z.array(z.string()).optional(),
      hardDenyPatterns: z.array(z.string()).optional(),
    })
    .optional(),
  performance: z
    .object({
      persistentAgyWorker: z.boolean().optional(),
      prewarmAgyWorker: z.boolean().optional(),
      maxTurnsPerSession: z.number().int().min(5).max(50).optional(),
      cacheEnabled: z.boolean().optional(),
      cacheTtlSeconds: z.number().int().min(10).max(86400).optional(),
      autoCheckUpdates: z.boolean().optional(),
      desktopNotifyOnAsk: z.boolean().optional(),
    })
    .optional(),
};

async function main() {
  const dataDir = resolveDataDir();
  const pluginRoot = path.resolve(getServerDir(), "..");
  const initialConfig = loadConfig(dataDir);
  const workerManager = new AgyWorkerManager({
    dataDir,
    maxTurnsPerSession: initialConfig.performance?.maxTurnsPerSession || 15,
  });
  const sockServer = startWorkerSocketServer(dataDir, workerManager);

  const cleanup = () => sockServer.close();
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.on("exit", cleanup);

  // Pre-warm persistent agy worker asynchronously in background
  maybePrewarmWorker(workerManager, initialConfig);

  const server = new McpServer(
    { name: "antigravity-auto-permission-control", version: getCurrentVersion(pluginRoot) },
    { capabilities: { resources: {}, tools: {} } }
  );

  server.registerResource(
    "control-panel",
    APP_URI,
    {
      title: "AI 审批设置面板",
      description: "Antigravity Auto Permission 图形控制面板",
      mimeType: APP_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: readUiHtml(),
        },
      ],
    })
  );

  server.registerTool(
    "open_control_panel",
    {
      title: "AI 审批设置",
      description:
        "打开 Antigravity Auto Permission 控制面板，用于配置审核模型、工具范围、风险策略及查看审核日志。",
      inputSchema: {
        tab: z.enum(["model", "policy", "simulate", "logs"]).optional(),
      },
      _meta: PANE_META,
    },
    async (args = {}) => {
      const state = buildState(dataDir, workerManager, pluginRoot, 50);
      return {
        content: [{ type: "text", text: summarizeState(state) }],
        structuredContent: {
          ...state,
          initialTab: args?.tab || "model",
        },
      };
    }
  );

  server.registerTool(
    "guard_get_state",
    {
      title: "读取 Guard 状态",
      description: "仅控制面板内部调用：获取脱敏配置与审核日志。",
      inputSchema: {
        limit: z.number().int().min(1).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ limit = 50 } = {}) => {
      const state = buildState(dataDir, workerManager, pluginRoot, limit);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: state,
      };
    }
  );

  server.registerTool(
    "guard_save_config",
    {
      title: "保存 Guard 配置",
      description: "仅控制面板内部调用：原子保存配置到 PLUGIN_DATA/config.json。",
      inputSchema: CONFIG_PATCH_SCHEMA,
      _meta: APP_ONLY_META,
    },
    async (patch = {}) => {
      const saved = saveConfig(dataDir, patch);
      if (saved.provider === "antigravity" && saved.enabled && saved.performance?.persistentAgyWorker !== false) {
        maybePrewarmWorker(workerManager, saved);
      } else {
        workerManager.stop();
      }
      const state = buildState(dataDir, workerManager, pluginRoot, 50);
      return {
        content: [{ type: "text", text: "saved" }],
        structuredContent: state,
      };
    }
  );

  server.registerTool(
    "guard_list_models",
    {
      title: "拉取可用模型列表",
      description: "仅控制面板内部调用：按当前或草稿供应商配置自动拉取所有可用模型。",
      inputSchema: {
        draft: z.object(CONFIG_PATCH_SCHEMA).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ draft } = {}) => {
      const current = loadConfig(dataDir);
      const cfg = draft
        ? {
            ...current,
            ...draft,
            apiKey:
              draft.clearApiKey === true
                ? ""
                : typeof draft.apiKey === "string" && draft.apiKey.trim()
                  ? draft.apiKey.trim()
                  : current.apiKey,
          }
        : current;
      const res = await listProviderModels(cfg, process.env);
      return {
        content: [{ type: "text", text: res.ok ? "ok" : "error" }],
        structuredContent: res,
      };
    }
  );

  server.registerTool(
    "guard_list_agy_models",
    {
      title: "获取 Antigravity 内置模型列表",
      description: "仅控制面板内部调用：通过 agy models 列出当前账号可用的内置模型。",
      inputSchema: {
        agyPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ agyPath } = {}) => {
      const bin = resolveAgyExecutable(agyPath || "agy", process.env);
      const res = await listAntigravityModels(bin);
      return {
        content: [{ type: "text", text: res.ok ? "ok" : "fallback" }],
        structuredContent: res,
      };
    }
  );

  server.registerTool(
    "guard_test_model",
    {
      title: "测试审核模型连通性",
      description: "仅控制面板内部调用：测试当前保存的或草稿中的审核模型连接。",
      inputSchema: {
        draft: z.object(CONFIG_PATCH_SCHEMA).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ draft } = {}) => {
      const current = loadConfig(dataDir);
      const cfg = draft
        ? {
            ...current,
            ...draft,
            apiKey:
              draft.clearApiKey === true
                ? ""
                : typeof draft.apiKey === "string" && draft.apiKey.trim()
                  ? draft.apiKey.trim()
                  : current.apiKey,
          }
        : current;
      const start = Date.now();
      try {
        const res = await callReviewerModel(
          cfg,
          {
            toolName: "run_command",
            args: { CommandLine: "echo connectivity-test" },
            cwd: process.cwd(),
          },
          process.env,
          { dataDir }
        );
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            ok: true,
            latencyMs: Date.now() - start,
            provider: cfg.provider,
            model: cfg.model,
            warmWorker: Boolean(res._warmWorker),
            result: { risk: res.risk, reason: res.reason },
          },
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: "error" }],
          structuredContent: {
            ok: false,
            latencyMs: Date.now() - start,
            provider: cfg.provider,
            model: cfg.model,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
  );

  server.registerTool(
    "guard_simulate_tool",
    {
      title: "模拟工具风险评估",
      description: "仅控制面板内部调用：模拟某个工具调用经过 scope / fastPath / AI 后的决策。",
      inputSchema: {
        toolName: z.string().min(1),
        argsJson: z.string().optional(),
        cwd: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ toolName, argsJson = "{}", cwd = "" }) => {
      let args = {};
      try {
        args = argsJson && argsJson.trim() ? JSON.parse(argsJson) : {};
      } catch (err) {
        return {
          content: [{ type: "text", text: "invalid json" }],
          structuredContent: {
            ok: false,
            error: `参数 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }

      const config = loadConfig(dataDir);
      const scope = shouldReviewTool(toolName, args, config.toolScope);
      if (!config.enabled) {
        return {
          content: [{ type: "text", text: "disabled" }],
          structuredContent: {
            ok: true,
            enabled: false,
            scope,
            hookOutput: { decision: "allow" },
            source: "disabled",
            risk: "unknown",
            reason: "插件总开关已关闭，直接放行",
            latencyMs: 0,
          },
        };
      }

      if (!scope.shouldReview) {
        return {
          content: [{ type: "text", text: "skipped" }],
          structuredContent: {
            ok: true,
            enabled: true,
            scope,
            hookOutput: { decision: "allow" },
            source: "scope_excluded",
            risk: "unknown",
            reason: `未纳入审核范围 (${scope.reason})`,
            latencyMs: 0,
          },
        };
      }

      const result = await evaluateToolCall(config, {
        toolName,
        args,
        cwd,
        workspacePaths: cwd ? [cwd] : [],
        dataDir,
        skipCache: true,
      });
      return {
        content: [{ type: "text", text: "simulated" }],
        structuredContent: {
          ok: true,
          enabled: true,
          scope,
          ...result,
        },
      };
    }
  );

  server.registerTool(
    "guard_clear_logs",
    {
      title: "清空审核日志",
      description: "仅控制面板内部调用：清空 audit.jsonl。",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      clearAuditLogs(dataDir);
      const state = buildState(dataDir, workerManager, pluginRoot, 50);
      return {
        content: [{ type: "text", text: "cleared" }],
        structuredContent: state,
      };
    }
  );

  server.registerTool(
    "guard_clear_cache",
    {
      title: "清空审核结果缓存",
      description: "仅控制面板内部调用：清空低风险审核结果缓存。",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      clearReviewCache(dataDir);
      const state = buildState(dataDir, workerManager, pluginRoot, 50);
      return {
        content: [{ type: "text", text: "cache cleared" }],
        structuredContent: state,
      };
    }
  );

  server.registerTool(
    "guard_restart_worker",
    {
      title: "重启常驻 agy 进程",
      description: "仅控制面板内部调用：重启并按需预热常驻 agy 评审进程。",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const cfg = loadConfig(dataDir);
      if (
        cfg.enabled &&
        cfg.provider === "antigravity" &&
        cfg.performance?.persistentAgyWorker !== false
      ) {
        await workerManager.restart({
          agyBin: resolveAgyBin(cfg),
          model: cfg.model,
          customInstructions: cfg.customInstructions || "",
          maxTurnsPerSession: cfg.performance?.maxTurnsPerSession || 15,
        });
      } else {
        workerManager.stop();
      }
      const state = buildState(dataDir, workerManager, pluginRoot, 50);
      return {
        content: [{ type: "text", text: "restarted" }],
        structuredContent: state,
      };
    }
  );

  server.registerTool(
    "guard_check_update",
    {
      title: "检查插件更新",
      description: "仅控制面板内部调用：检查 npm 上是否有新版本。",
      inputSchema: {
        force: z.boolean().optional(),
        registryUrl: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ force = false, registryUrl } = {}) => {
      const currentVersion = getCurrentVersion(pluginRoot);
      const reg =
        registryUrl ||
        process.env.ANTIGRAVITY_AUTO_PERMISSION_REGISTRY ||
        DEFAULT_REGISTRY;
      const res = await checkForUpdate({
        currentVersion,
        dataDir,
        force,
        registryUrl: reg,
        timeoutMs: 4000,
      });
      return {
        content: [{ type: "text", text: res.ok ? (res.hasUpdate ? "update_available" : "up_to_date") : "error" }],
        structuredContent: res,
      };
    }
  );

  server.registerTool(
    "guard_apply_update",
    {
      title: "更新插件到最新版",
      description: "仅控制面板内部调用：从 npm 下载并校验 SHA-512 后安装更新。",
      inputSchema: {
        targetVersion: z.string().optional(),
        registryUrl: z.string().optional(),
        agyPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ targetVersion = "latest", registryUrl, agyPath } = {}) => {
      const cfg = loadConfig(dataDir);
      const reg =
        registryUrl ||
        process.env.ANTIGRAVITY_AUTO_PERMISSION_REGISTRY ||
        DEFAULT_REGISTRY;
      const agyBin = agyPath || resolveAgyBin(cfg);
      try {
        const res = await applyUpdate({
          pluginRoot,
          dataDir,
          registryUrl: reg,
          agyBin,
          targetVersion,
        });
        return {
          content: [{ type: "text", text: "updated" }],
          structuredContent: res,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: "error" }],
          structuredContent: {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `[antigravity-auto-permission] server fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`
  );
  process.exit(1);
});
