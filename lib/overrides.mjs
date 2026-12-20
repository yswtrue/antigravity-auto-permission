import { classifyTool } from "./matcher.mjs";

const FILE_READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "find_by_name",
  "grep_search",
  "list_dir",
]);

const FILE_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
]);

function extractPath(args) {
  if (!args || typeof args !== "object") return "";
  return String(
    args.Path ??
      args.path ??
      args.AbsolutePath ??
      args.TargetFile ??
      args.DirectoryPath ??
      args.SearchPath ??
      ""
  ).trim();
}

function extractUrl(args) {
  if (!args || typeof args !== "object") return "";
  return String(args.Url ?? args.url ?? args.uri ?? "").trim();
}

function extractHostname(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || "";
  } catch {
    return "";
  }
}

export function buildPermissionOverrides(toolName, args) {
  const name = String(toolName || "").trim();
  const lower = name.toLowerCase();
  const category = classifyTool(name);

  if (category === "terminal") {
    const rawCmd =
      args && typeof args === "object"
        ? String(args.CommandLine ?? args.commandLine ?? args.command ?? "")
        : "";
    const firstLine = rawCmd.split(/\r?\n/, 1)[0].trim();
    return firstLine ? [`command(${firstLine})`] : [];
  }

  if (FILE_READ_TOOLS.has(lower)) {
    const targetPath = extractPath(args);
    return targetPath ? [`read_file(${targetPath})`] : [];
  }

  if (FILE_WRITE_TOOLS.has(lower)) {
    const targetPath = extractPath(args);
    return targetPath ? [`write_file(${targetPath})`] : [];
  }

  if (lower === "call_mcp_tool" && args && typeof args === "object") {
    const server = String(args.ServerName ?? args.serverName ?? "").trim();
    const tool = String(args.ToolName ?? args.toolName ?? "").trim();
    if (server && tool) return [`mcp(${server}/${tool})`];
    if (server) return [`mcp(${server}/*)`];
    return [];
  }

  if (
    (lower === "read_resource" || lower === "list_resources") &&
    args &&
    typeof args === "object"
  ) {
    const server = String(args.ServerName ?? args.serverName ?? "").trim();
    return server ? [`mcp(${server}/*)`] : [];
  }

  if (category === "mcp") {
    return name ? [`mcp(${name})`] : [];
  }

  if (category === "web_browser") {
    const rawUrl = extractUrl(args);
    const hostname = extractHostname(rawUrl);
    if (!hostname) return [];
    if (lower.startsWith("browser_") || lower === "open_browser_url") {
      return [`read_url(${hostname})`, `execute_url(${hostname})`];
    }
    return [`read_url(${hostname})`];
  }

  return [];
}

export function decisionToHookOutput(action, _risk, reason, overrides = []) {
  const safeReason = typeof reason === "string" ? reason.slice(0, 500) : "";

  switch (action) {
    case "auto_approve": {
      const out = { decision: "allow" };
      if (safeReason) out.reason = safeReason;
      if (Array.isArray(overrides) && overrides.length > 0) {
        out.permissionOverrides = overrides;
      }
      return out;
    }
    case "allow_without_override":
    case "pass_through": {
      const out = { decision: "allow" };
      if (safeReason) out.reason = safeReason;
      return out;
    }
    case "ask": {
      const out = { decision: "ask" };
      if (safeReason) out.reason = safeReason;
      return out;
    }
    case "force_ask": {
      const out = { decision: "force_ask" };
      if (safeReason) out.reason = safeReason;
      return out;
    }
    case "deny": {
      const out = { decision: "deny" };
      if (safeReason) out.reason = safeReason;
      return out;
    }
    default: {
      const out = { decision: "ask" };
      if (safeReason) out.reason = safeReason;
      return out;
    }
  }
}
