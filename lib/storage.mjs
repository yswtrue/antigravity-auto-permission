import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PLUGIN_NAME = "antigravity-auto-permission";
export const CONFIG_FILENAME = "config.json";
export const AUDIT_FILENAME = "audit.jsonl";
export const CACHE_FILENAME = "review-cache.json";
export const WORKER_SOCKET_FILENAME = "agy-worker.sock";
export const MAX_AUDIT_LINES = 500;
export const KEEP_AUDIT_LINES = 300;
export const MAX_CACHE_ENTRIES = 200;

export const VALID_PROVIDERS = new Set([
  "antigravity",
  "openai_compatible",
  "gemini",
  "anthropic",
  "ollama",
]);

export const VALID_ACTIONS = new Set([
  "auto_approve",
  "allow_without_override",
  "pass_through",
  "ask",
  "force_ask",
  "deny",
]);

export const VALID_SCOPE_MODES = new Set(["categories", "all"]);

export const DEFAULT_CONFIG = {
  enabled: true,
  provider: "openai_compatible",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  apiKeyEnvVar: "",
  model: "gpt-4o-mini",
  timeoutMs: 8000,
  toolScope: {
    mode: "categories",
    categories: {
      terminal: true,
      files: true,
      mcp: true,
      web_browser: true,
      other: false,
    },
    includeTools: [],
    excludeTools: ["antigravity-auto-permission_*"],
  },
  policies: {
    lowRiskAction: "auto_approve",
    mediumRiskAction: "ask",
    highRiskAction: "force_ask",
    onErrorOrTimeout: "ask",
  },
  fastPath: {
    enabled: true,
    allowSafeReadOnly: true,
    allowWorkspaceFiles: true,
    extraSafePatterns: [],
    hardDenyPatterns: [
      "rm\\s+-rf\\s+/(?:\\s|$)",
      "mkfs\\.",
      "dd\\s+if=.*of=/dev/",
      ":\\(\\)\\{\\s*:\\|:\\&\\s*\\};:",
      "chmod\\s+-R\\s+777\\s+/",
    ],
  },
  performance: {
    persistentAgyWorker: true,
    prewarmAgyWorker: true,
    maxTurnsPerSession: 15,
    cacheEnabled: true,
    cacheTtlSeconds: 600,
    autoCheckUpdates: true,
    desktopNotifyOnAsk: true,
  },
  customInstructions: "",
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function cloneDefaultConfig() {
  return structuredClone(DEFAULT_CONFIG);
}

function sanitizeStringArray(arr, fallback) {
  if (!Array.isArray(arr)) return [...fallback];
  return arr
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
}

function normalizeConfig(raw) {
  const d = cloneDefaultConfig();
  if (!isPlainObject(raw)) return d;

  const out = cloneDefaultConfig();
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (typeof raw.provider === "string" && VALID_PROVIDERS.has(raw.provider)) {
    out.provider = raw.provider;
  }
  if (typeof raw.baseUrl === "string") out.baseUrl = raw.baseUrl.trim();
  if (typeof raw.apiKey === "string") out.apiKey = raw.apiKey;
  if (typeof raw.apiKeyEnvVar === "string") {
    out.apiKeyEnvVar = raw.apiKeyEnvVar.trim();
  }
  if (typeof raw.model === "string") out.model = raw.model.trim();
  if (typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)) {
    out.timeoutMs = Math.min(60000, Math.max(1000, Math.round(raw.timeoutMs)));
  }
  if (typeof raw.customInstructions === "string") {
    out.customInstructions = raw.customInstructions.slice(0, 4000);
  }

  if (isPlainObject(raw.toolScope)) {
    if (
      typeof raw.toolScope.mode === "string" &&
      VALID_SCOPE_MODES.has(raw.toolScope.mode)
    ) {
      out.toolScope.mode = raw.toolScope.mode;
    }
    if (isPlainObject(raw.toolScope.categories)) {
      for (const key of Object.keys(d.toolScope.categories)) {
        if (typeof raw.toolScope.categories[key] === "boolean") {
          out.toolScope.categories[key] = raw.toolScope.categories[key];
        }
      }
    }
    if (Array.isArray(raw.toolScope.includeTools)) {
      out.toolScope.includeTools = sanitizeStringArray(
        raw.toolScope.includeTools,
        d.toolScope.includeTools
      );
    }
    if (Array.isArray(raw.toolScope.excludeTools)) {
      out.toolScope.excludeTools = sanitizeStringArray(
        raw.toolScope.excludeTools,
        d.toolScope.excludeTools
      );
    }
  }

  if (isPlainObject(raw.policies)) {
    for (const key of Object.keys(d.policies)) {
      if (
        typeof raw.policies[key] === "string" &&
        VALID_ACTIONS.has(raw.policies[key])
      ) {
        out.policies[key] = raw.policies[key];
      }
    }
  }

  if (isPlainObject(raw.fastPath)) {
    if (typeof raw.fastPath.enabled === "boolean") {
      out.fastPath.enabled = raw.fastPath.enabled;
    }
    if (typeof raw.fastPath.allowSafeReadOnly === "boolean") {
      out.fastPath.allowSafeReadOnly = raw.fastPath.allowSafeReadOnly;
    }
    if (typeof raw.fastPath.allowWorkspaceFiles === "boolean") {
      out.fastPath.allowWorkspaceFiles = raw.fastPath.allowWorkspaceFiles;
    }
    if (Array.isArray(raw.fastPath.extraSafePatterns)) {
      out.fastPath.extraSafePatterns = sanitizeStringArray(
        raw.fastPath.extraSafePatterns,
        d.fastPath.extraSafePatterns
      );
    }
    if (Array.isArray(raw.fastPath.hardDenyPatterns)) {
      out.fastPath.hardDenyPatterns = sanitizeStringArray(
        raw.fastPath.hardDenyPatterns,
        d.fastPath.hardDenyPatterns
      );
    }
  }

  if (isPlainObject(raw.performance)) {
    if (typeof raw.performance.persistentAgyWorker === "boolean") {
      out.performance.persistentAgyWorker = raw.performance.persistentAgyWorker;
    }
    if (typeof raw.performance.prewarmAgyWorker === "boolean") {
      out.performance.prewarmAgyWorker = raw.performance.prewarmAgyWorker;
    }
    if (
      typeof raw.performance.maxTurnsPerSession === "number" &&
      Number.isFinite(raw.performance.maxTurnsPerSession)
    ) {
      out.performance.maxTurnsPerSession = Math.min(
        50,
        Math.max(5, Math.round(raw.performance.maxTurnsPerSession))
      );
    }
    if (typeof raw.performance.cacheEnabled === "boolean") {
      out.performance.cacheEnabled = raw.performance.cacheEnabled;
    }
    if (
      typeof raw.performance.cacheTtlSeconds === "number" &&
      Number.isFinite(raw.performance.cacheTtlSeconds)
    ) {
      out.performance.cacheTtlSeconds = Math.min(
        86400,
        Math.max(10, Math.round(raw.performance.cacheTtlSeconds))
      );
    }
    if (typeof raw.performance.autoCheckUpdates === "boolean") {
      out.performance.autoCheckUpdates = raw.performance.autoCheckUpdates;
    }
    if (typeof raw.performance.desktopNotifyOnAsk === "boolean") {
      out.performance.desktopNotifyOnAsk = raw.performance.desktopNotifyOnAsk;
    }
  }

  return out;
}

export function resolveDataDir(argv = process.argv, env = process.env) {
  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (val && !val.includes("${")) {
        return val;
      }
    }
  }
  const envDir = (env.PLUGIN_DATA || "").trim();
  if (envDir && !envDir.includes("${")) {
    return envDir;
  }
  return path.join(os.homedir(), ".gemini", "config", "plugin-data", PLUGIN_NAME);
}

function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dataDir, 0o700);
  } catch {
    // ignore on platforms that don't support chmod
  }
}

export function getConfigPath(dataDir) {
  return path.join(dataDir, CONFIG_FILENAME);
}

export function getAuditLogPath(dataDir) {
  return path.join(dataDir, AUDIT_FILENAME);
}

export function getCachePath(dataDir) {
  return path.join(dataDir, CACHE_FILENAME);
}

export function getWorkerSocketPath(dataDir) {
  return path.join(dataDir, WORKER_SOCKET_FILENAME);
}

export function loadConfig(dataDir = resolveDataDir()) {
  const cfgPath = getConfigPath(dataDir);
  try {
    const rawText = fs.readFileSync(cfgPath, "utf8");
    return normalizeConfig(JSON.parse(rawText));
  } catch {
    return cloneDefaultConfig();
  }
}

export function saveConfig(dataDir, patch) {
  ensureDataDir(dataDir);
  const current = loadConfig(dataDir);
  const p = isPlainObject(patch) ? patch : {};

  const merged = {
    ...current,
    ...(typeof p.enabled === "boolean" ? { enabled: p.enabled } : {}),
    ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
    ...(typeof p.baseUrl === "string" ? { baseUrl: p.baseUrl } : {}),
    ...(typeof p.apiKeyEnvVar === "string" ? { apiKeyEnvVar: p.apiKeyEnvVar } : {}),
    ...(typeof p.model === "string" ? { model: p.model } : {}),
    ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
    ...(typeof p.customInstructions === "string"
      ? { customInstructions: p.customInstructions }
      : {}),
    toolScope: isPlainObject(p.toolScope)
      ? {
          ...current.toolScope,
          ...p.toolScope,
          categories: isPlainObject(p.toolScope.categories)
            ? { ...current.toolScope.categories, ...p.toolScope.categories }
            : current.toolScope.categories,
        }
      : current.toolScope,
    policies: isPlainObject(p.policies)
      ? { ...current.policies, ...p.policies }
      : current.policies,
    fastPath: isPlainObject(p.fastPath)
      ? { ...current.fastPath, ...p.fastPath }
      : current.fastPath,
    performance: isPlainObject(p.performance)
      ? { ...current.performance, ...p.performance }
      : current.performance,
  };

  if (p.clearApiKey === true) {
    merged.apiKey = "";
  } else if (typeof p.apiKey === "string" && p.apiKey.trim().length > 0) {
    merged.apiKey = p.apiKey.trim();
  } else {
    merged.apiKey = current.apiKey;
  }

  const normalized = normalizeConfig(merged);
  const cfgPath = getConfigPath(dataDir);
  const tmpPath = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, cfgPath);
  try {
    fs.chmodSync(cfgPath, 0o600);
  } catch {
    // ignore
  }
  return normalized;
}

export function maskSecret(secret) {
  if (!secret || typeof secret !== "string") return "";
  if (secret.length <= 8) return "••••••••";
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

export function maskConfig(cfg, env = process.env) {
  const safe = structuredClone(cfg);
  const apiKey = typeof safe.apiKey === "string" ? safe.apiKey : "";
  delete safe.apiKey;
  const envVarName = (safe.apiKeyEnvVar || "").trim();
  const hasEnvApiKey = Boolean(envVarName && env[envVarName]);
  return {
    ...safe,
    hasApiKey: apiKey.length > 0,
    apiKeyMasked: maskSecret(apiKey),
    hasEnvApiKey,
  };
}

export function appendAuditLog(dataDir, entry) {
  try {
    ensureDataDir(dataDir);
    const logPath = getAuditLogPath(dataDir);
    const record = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    const content = fs.readFileSync(logPath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length > MAX_AUDIT_LINES) {
      const kept = lines.slice(-KEEP_AUDIT_LINES);
      const tmpPath = `${logPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, kept.join("\n") + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, logPath);
    }
  } catch {
    // Audit logging must never break tool execution
  }
}

export function readAuditLogs(dataDir, limit = 50) {
  const logPath = getAuditLogPath(dataDir);
  try {
    const content = fs.readFileSync(logPath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    const slice = lines.slice(-Math.max(1, Math.min(300, limit))).reverse();
    const entries = [];
    for (const line of slice) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // skip corrupted line
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export function clearAuditLogs(dataDir) {
  try {
    const logPath = getAuditLogPath(dataDir);
    if (fs.existsSync(logPath)) {
      fs.writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600 });
    }
  } catch {
    // ignore
  }
}

export function computeReviewCacheKey(parts) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex");
}

function readRawCache(dataDir) {
  const cachePath = getCachePath(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawCache(dataDir, data) {
  ensureDataDir(dataDir);
  const cachePath = getCachePath(dataDir);
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, cachePath);
  try {
    fs.chmodSync(cachePath, 0o600);
  } catch {}
}

export function lookupReviewCache(dataDir, key, now = Date.now()) {
  if (!dataDir || !key) return null;
  const cache = readRawCache(dataDir);
  const entry = cache[key];
  if (!entry || typeof entry !== "object") return null;
  if (entry.risk !== "low") return null;
  if (typeof entry.expiresAt !== "number" || entry.expiresAt <= now) {
    return null;
  }
  return { risk: "low", reason: String(entry.reason || "缓存的低风险评估") };
}

export function storeReviewCache(dataDir, key, result, ttlSeconds = 600, now = Date.now()) {
  if (!dataDir || !key || !result || result.risk !== "low") return;
  try {
    const cache = readRawCache(dataDir);
    // Prune expired entries first
    for (const [k, v] of Object.entries(cache)) {
      if (!v || typeof v.expiresAt !== "number" || v.expiresAt <= now) {
        delete cache[k];
      }
    }
    cache[key] = {
      risk: "low",
      reason: String(result.reason || "").slice(0, 300),
      storedAt: now,
      expiresAt: now + Math.max(10, Number(ttlSeconds) || 600) * 1000,
    };
    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => (cache[a].storedAt || 0) - (cache[b].storedAt || 0));
      for (const oldKey of keys.slice(0, keys.length - MAX_CACHE_ENTRIES)) {
        delete cache[oldKey];
      }
    }
    writeRawCache(dataDir, cache);
  } catch {
    // Cache failures must never break hook execution
  }
}

export function clearReviewCache(dataDir) {
  try {
    const cachePath = getCachePath(dataDir);
    if (fs.existsSync(cachePath)) {
      fs.writeFileSync(cachePath, "{}", { encoding: "utf8", mode: 0o600 });
    }
  } catch {}
}

export function getReviewCacheStats(dataDir, now = Date.now()) {
  const cache = readRawCache(dataDir);
  let validCount = 0;
  for (const v of Object.values(cache)) {
    if (v && typeof v.expiresAt === "number" && v.expiresAt > now && v.risk === "low") {
      validCount += 1;
    }
  }
  return { count: validCount };
}
