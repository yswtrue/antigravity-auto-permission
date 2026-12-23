import fs from "node:fs";
import path from "node:path";

const TERMINAL_TOOLS = new Set([
  "run_command",
  "send_command_input",
  "command_status",
  "bash",
  "shell",
  "execute_command",
]);

const FILE_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "find_by_name",
  "grep_search",
  "list_dir",
  "delete_file",
]);

const CORE_NON_MCP_TOOLS = new Set([
  ...TERMINAL_TOOLS,
  ...FILE_TOOLS,
  "search_web",
  "read_url_content",
  "open_browser_url",
  "ask_question",
  "update_focus",
  "update_steps",
  "send_message",
  "schedule",
  "manage_task",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "run_workflow",
  "search_marketplace",
  "list_plugin_accounts",
  "enter_plan_mode",
  "exit_plan_mode",
  "swarm",
]);

const MCP_META_TOOLS = new Set([
  "call_mcp_tool",
  "read_resource",
  "list_resources",
]);

const WEB_TOOLS = new Set([
  "search_web",
  "read_url_content",
  "open_browser_url",
]);

const READ_ONLY_SAFE_TOOLS = new Set([
  "list_dir",
  "find_by_name",
  "grep_search",
  "view_file_outline",
  "command_status",
  "update_focus",
  "update_steps",
  "ask_question",
  "enter_plan_mode",
  "exit_plan_mode",
  "list_plugin_accounts",
  "search_marketplace",
]);

const WORKSPACE_SAFE_FILE_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "find_by_name",
  "grep_search",
  "list_dir",
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".git",
  ".agents",
  ".agent",
  "_agents",
  "_agent",
  ".gemini",
  ".vscode",
  ".ssh",
]);

const SENSITIVE_EXT_REGEX = /\.(?:pem|key|p12|pfx)$/i;
const SENSITIVE_KEY_NAME_REGEX = /^id_(?:rsa|ed25519|ecdsa|dsa)$/i;

function extractFilePath(args) {
  if (!args || typeof args !== "object") return "";
  return String(
    args.Path ??
      args.path ??
      args.AbsolutePath ??
      args.TargetFile ??
      args.DirectoryPath ??
      args.SearchPath ??
      args.SearchDirectory ??
      ""
  ).trim();
}

function isSensitiveWorkspacePath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  if (!normalized) return false;
  const parts = normalized.split("/").filter(Boolean);
  for (const part of parts) {
    if (SENSITIVE_DIR_SEGMENTS.has(part.toLowerCase())) {
      return true;
    }
  }
  const base = (parts[parts.length - 1] || "").toLowerCase();
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    SENSITIVE_EXT_REGEX.test(base) ||
    SENSITIVE_KEY_NAME_REGEX.test(base)
  ) {
    return true;
  }
  return false;
}

function resolveRealish(targetPath) {
  const abs = path.resolve(targetPath);
  const trailing = [];
  let cursor = abs;
  while (true) {
    if (fs.existsSync(cursor)) {
      const realBase = fs.realpathSync(cursor);
      return trailing.length > 0
        ? path.join(realBase, ...trailing.reverse())
        : realBase;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

function isPathInsideRoots(targetPath, roots) {
  let targetReal;
  try {
    targetReal = resolveRealish(targetPath);
  } catch {
    return { inside: false, relPath: "" };
  }

  for (const root of roots) {
    if (!root || typeof root !== "string") continue;
    let rootReal;
    try {
      rootReal = resolveRealish(root);
    } catch {
      continue;
    }
    const rel = path.relative(rootReal, targetReal);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return { inside: true, relPath: rel };
    }
  }
  return { inside: false, relPath: "" };
}

const SHELL_UNSAFE_META = /[;|`<>]|\$\(|&&|\|\||\n|\r/;
const SAFE_COMMAND_REGEX =
  /^(?:git\s+(?:status|diff|log|show|branch|tag|rev-parse)(?:\s|$)|ls(?:\s|$)|pwd(?:\s|$)|which(?:\s|$)|whoami(?:\s|$)|uname(?:\s|$)|cat(?:\s|$)|head(?:\s|$)|tail(?:\s|$)|wc(?:\s|$)|echo(?:\s|$))/;

export function classifyTool(toolName = "") {
  const name = String(toolName || "").trim().toLowerCase();
  if (!name) return "other";
  if (TERMINAL_TOOLS.has(name)) return "terminal";
  if (FILE_TOOLS.has(name)) return "files";
  if (WEB_TOOLS.has(name) || name.startsWith("browser_")) return "web_browser";
  if (MCP_META_TOOLS.has(name) || name.startsWith("mcp_")) return "mcp";
  if (name.includes("_") && !CORE_NON_MCP_TOOLS.has(name)) return "mcp";
  return "other";
}

export function globMatch(pattern, value) {
  if (!pattern || typeof pattern !== "string") return false;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  const regex = new RegExp(`^${escaped}$`, "i");
  return regex.test(String(value || ""));
}

function getCandidateNames(toolName, args) {
  const names = [String(toolName || "")];
  const lower = String(toolName || "").toLowerCase();
  if (lower === "call_mcp_tool" && args && typeof args === "object") {
    const server = String(args.ServerName || args.serverName || "").trim();
    const tool = String(args.ToolName || args.toolName || "").trim();
    if (server && tool) {
      names.push(`${server}/${tool}`, `${server}_${tool}`);
    } else if (server) {
      names.push(server);
    }
  } else if (
    (lower === "read_resource" || lower === "list_resources") &&
    args &&
    typeof args === "object"
  ) {
    const server = String(args.ServerName || args.serverName || "").trim();
    if (server) names.push(`${server}/*`, server);
  }
  return names;
}

export function isSelfControlTool(toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  if (
    lower.startsWith("antigravity-auto-permission_") ||
    lower.startsWith("ai-permission-guard_")
  ) {
    return true;
  }
  if (
    (lower === "call_mcp_tool" ||
      lower === "read_resource" ||
      lower === "list_resources") &&
    args &&
    typeof args === "object"
  ) {
    const server = String(args.ServerName || args.serverName || "")
      .trim()
      .toLowerCase();
    if (
      server === "antigravity-auto-permission_ui" ||
      server === "antigravity-auto-permission_control" ||
      server.startsWith("antigravity-auto-permission_") ||
      server === "ai-permission-guard_control" ||
      server.startsWith("ai-permission-guard_")
    ) {
      return true;
    }
  }
  return false;
}

export function shouldReviewTool(toolName, args, toolScope = {}) {
  if (isSelfControlTool(toolName, args)) {
    return { shouldReview: false, reason: "self-control tool excluded", category: "mcp" };
  }

  const category = classifyTool(toolName);
  const candidates = getCandidateNames(toolName, args);
  const excludeList = Array.isArray(toolScope.excludeTools)
    ? toolScope.excludeTools
    : [];
  const includeList = Array.isArray(toolScope.includeTools)
    ? toolScope.includeTools
    : [];

  for (const pattern of excludeList) {
    if (candidates.some((name) => globMatch(pattern, name))) {
      return {
        shouldReview: false,
        reason: `excluded by pattern: ${pattern}`,
        category,
      };
    }
  }

  for (const pattern of includeList) {
    if (candidates.some((name) => globMatch(pattern, name))) {
      return {
        shouldReview: true,
        reason: `included by pattern: ${pattern}`,
        category,
      };
    }
  }

  if (toolScope.mode === "all") {
    return { shouldReview: true, reason: "mode=all", category };
  }

  const categories = toolScope.categories || {};
  const enabled = Boolean(categories[category]);
  return {
    shouldReview: enabled,
    reason: enabled ? `category enabled: ${category}` : `category disabled: ${category}`,
    category,
  };
}

function extractCommandLine(toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  if (!TERMINAL_TOOLS.has(lower) || !args || typeof args !== "object") {
    return "";
  }
  return String(
    args.CommandLine ?? args.commandLine ?? args.command ?? args.Input ?? ""
  ).trim();
}

function extractTargetText(toolName, args) {
  const cmd = extractCommandLine(toolName, args);
  if (cmd) return cmd;
  try {
    return JSON.stringify(args || {}).slice(0, 4000);
  } catch {
    return String(args || "").slice(0, 4000);
  }
}

export function checkFastPath(toolName, args, fastPath = {}, context = {}) {
  if (!fastPath || fastPath.enabled === false) {
    return { hit: false };
  }

  const targetText = extractTargetText(toolName, args);
  const hardDenyPatterns = Array.isArray(fastPath.hardDenyPatterns)
    ? fastPath.hardDenyPatterns
    : [];

  for (const pattern of hardDenyPatterns) {
    if (!pattern) continue;
    try {
      const re = new RegExp(pattern, "i");
      if (re.test(targetText)) {
        return {
          hit: true,
          risk: "high",
          source: "fast_path_deny",
          reason: `命中高危拦截规则: ${pattern}`,
        };
      }
    } catch {
      // ignore invalid user regex
    }
  }

  const lower = String(toolName || "").toLowerCase();

  if (fastPath.allowSafeReadOnly) {
    if (READ_ONLY_SAFE_TOOLS.has(lower)) {
      return {
        hit: true,
        risk: "low",
        source: "fast_path_safe",
        reason: `只读安全工具快路径: ${toolName}`,
      };
    }

    const cmd = extractCommandLine(toolName, args);
    if (
      cmd &&
      !SHELL_UNSAFE_META.test(cmd) &&
      SAFE_COMMAND_REGEX.test(cmd)
    ) {
      return {
        hit: true,
        risk: "low",
        source: "fast_path_safe",
        reason: "只读安全命令快路径",
      };
    }
  }

  if (fastPath.allowWorkspaceFiles && WORKSPACE_SAFE_FILE_TOOLS.has(lower)) {
    const rawPath = extractFilePath(args);
    const cwd = String(context?.cwd || "").trim();
    const wsRoots = Array.isArray(context?.workspacePaths)
      ? context.workspacePaths.filter((p) => typeof p === "string" && p.trim().length > 0)
      : [];
    const roots = wsRoots.length > 0 ? wsRoots : cwd ? [cwd] : [];

    if (rawPath && roots.length > 0) {
      let resolvedTarget = "";
      if (path.isAbsolute(rawPath)) {
        resolvedTarget = rawPath;
      } else if (cwd) {
        resolvedTarget = path.resolve(cwd, rawPath);
      }

      if (resolvedTarget) {
        const check = isPathInsideRoots(resolvedTarget, roots);
        if (check.inside && !isSensitiveWorkspacePath(check.relPath)) {
          return {
            hit: true,
            risk: "low",
            source: "fast_path_workspace",
            reason: "工作区内安全文件操作快路径",
          };
        }
      }
    }
  }

  const extraSafePatterns = Array.isArray(fastPath.extraSafePatterns)
    ? fastPath.extraSafePatterns
    : [];
  for (const pattern of extraSafePatterns) {
    if (!pattern) continue;
    try {
      const re = new RegExp(pattern, "i");
      if (re.test(targetText)) {
        return {
          hit: true,
          risk: "low",
          source: "fast_path_safe",
          reason: `命中自定义安全规则: ${pattern}`,
        };
      }
    } catch {
      // ignore invalid user regex
    }
  }

  return { hit: false };
}
