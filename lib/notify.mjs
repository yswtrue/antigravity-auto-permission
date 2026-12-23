import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function findBinary(name, env = process.env) {
  const dirs = [];
  if (env.PATH) {
    dirs.push(...env.PATH.split(path.delimiter).filter(Boolean));
  }
  dirs.push("/run/current-system/sw/bin", "/usr/bin", "/usr/local/bin");

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return null;
}

export function formatToolLabel(toolName, args) {
  const name = String(toolName || "").trim();
  const lower = name.toLowerCase();
  if (lower === "call_mcp_tool" && args && typeof args === "object") {
    const server = String(args.ServerName ?? args.serverName ?? "").trim();
    const tool = String(args.ToolName ?? args.toolName ?? "").trim();
    if (server && tool) return `${server}/${tool}`;
    if (server) return server;
  }
  if (
    (lower === "run_command" || lower === "bash" || lower === "shell" || lower === "execute_command") &&
    args &&
    typeof args === "object"
  ) {
    const cmd = String(args.CommandLine ?? args.commandLine ?? args.command ?? "").trim();
    if (cmd) {
      const firstLine = cmd.split(/\r?\n/, 1)[0].trim();
      return firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
    }
  }
  return name || "tool";
}

function spawnDetached(bin, args) {
  try {
    const child = spawn(bin, args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function sendDesktopNotification(
  { decision, risk, toolName, args, reason },
  env = process.env
) {
  if (decision !== "ask" && decision !== "force_ask" && decision !== "deny") {
    return { sent: false, backend: null };
  }
  if (env.AI_PERMISSION_GUARD_NO_NOTIFY === "1") {
    return { sent: false, backend: "suppressed" };
  }

  const label = formatToolLabel(toolName, args);
  const title = `AI 审批 (${risk || decision}) · ${label}`.slice(0, 120);
  const body = String(reason || `触发策略: ${decision}`).trim().slice(0, 240);
  const isUrgent = risk === "high" || decision === "deny";
  const icon = isUrgent ? "dialog-warning" : "dialog-information";
  const urgency = isUrgent ? "critical" : "normal";

  if (process.platform === "linux") {
    const notifySend = findBinary("notify-send", env);
    if (notifySend) {
      const ok = spawnDetached(notifySend, [
        "-u",
        urgency,
        "-t",
        "8000",
        "-a",
        "Antigravity Auto Permission",
        title,
        body,
      ]);
      return { sent: ok, backend: ok ? "notify-send" : null };
    }

    const busctl = findBinary("busctl", env);
    if (busctl) {
      const ok = spawnDetached(busctl, [
        "--user",
        "call",
        "org.freedesktop.Notifications",
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
        "Notify",
        "susssasa{sv}i",
        "Antigravity Auto Permission",
        "0",
        icon,
        title,
        body,
        "0",
        "0",
        "8000",
      ]);
      return { sent: ok, backend: ok ? "busctl" : null };
    }

    const gdbus = findBinary("gdbus", env);
    if (gdbus) {
      const ok = spawnDetached(gdbus, [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.Notifications",
        "--object-path",
        "/org/freedesktop/Notifications",
        "--method",
        "org.freedesktop.Notifications.Notify",
        "Antigravity Auto Permission",
        "0",
        icon,
        title,
        body,
        "[]",
        "{}",
        "8000",
      ]);
      return { sent: ok, backend: ok ? "gdbus" : null };
    }

    return { sent: false, backend: null };
  }

  if (process.platform === "darwin") {
    const osascript = findBinary("osascript", env);
    if (osascript) {
      const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
      const ok = spawnDetached(osascript, ["-e", script]);
      return { sent: ok, backend: ok ? "osascript" : null };
    }
  }

  return { sent: false, backend: null };
}
