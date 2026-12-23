#!/usr/bin/env node
import {
  appendAuditLog,
  loadConfig,
  resolveDataDir,
} from "../lib/storage.mjs";
import { shouldReviewTool } from "../lib/matcher.mjs";
import { sendDesktopNotification } from "../lib/notify.mjs";
import { evaluateToolCall, summarizeArgs } from "../lib/reviewer.mjs";

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  if (process.env.AI_PERMISSION_GUARD_INTERNAL === "1") {
    emit({ decision: "allow" });
    return;
  }

  const dataDir = resolveDataDir();
  const config = loadConfig(dataDir);

  const raw = await readStdin();
  if (!raw.trim()) {
    emit({ decision: "allow" });
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    emit({ decision: "allow" });
    return;
  }

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || "").trim();
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const cwd = String(payload?.cwd || "");
  const workspacePaths = Array.isArray(payload?.workspacePaths)
    ? payload.workspacePaths
    : [];

  if (!config.enabled || !toolName) {
    emit({ decision: "allow" });
    return;
  }

  const scope = shouldReviewTool(toolName, args, config.toolScope);
  if (!scope.shouldReview) {
    emit({ decision: "allow" });
    return;
  }

  const evaluation = await evaluateToolCall(config, {
    toolName,
    args,
    cwd,
    workspacePaths,
    dataDir,
  });

  appendAuditLog(dataDir, {
    toolName,
    category: scope.category,
    argsSummary: summarizeArgs(args, 240),
    source: evaluation.source,
    risk: evaluation.risk,
    decision: evaluation.hookOutput.decision,
    reason: evaluation.reason,
    latencyMs: evaluation.latencyMs,
    provider: config.provider,
    model: config.model,
  });

  if (
    config.performance?.desktopNotifyOnAsk !== false &&
    (evaluation.hookOutput.decision === "ask" ||
      evaluation.hookOutput.decision === "force_ask" ||
      evaluation.hookOutput.decision === "deny")
  ) {
    sendDesktopNotification({
      decision: evaluation.hookOutput.decision,
      risk: evaluation.risk,
      toolName,
      args,
      reason: evaluation.reason,
    });
  }

  emit(evaluation.hookOutput);
}

main().catch((err) => {
  try {
    const dataDir = resolveDataDir();
    const config = loadConfig(dataDir);
    const fallback = config?.policies?.onErrorOrTimeout || "ask";
    emit({
      decision: fallback === "auto_approve" ? "allow" : fallback,
      reason: `Antigravity Auto Permission 异常: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
    });
  } catch {
    emit({ decision: "ask", reason: "Antigravity Auto Permission internal error" });
  }
  process.exit(0);
});
