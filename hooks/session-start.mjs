#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveDataDir } from "../lib/storage.mjs";
import {
  DEFAULT_REGISTRY,
  checkForUpdate,
  getCurrentVersion,
} from "../lib/updater.mjs";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  if (process.env.AI_PERMISSION_GUARD_INTERNAL === "1") {
    emit({});
    return;
  }

  const dataDir = resolveDataDir();
  const config = loadConfig(dataDir);

  if (!config.enabled || config.performance?.autoCheckUpdates === false) {
    emit({});
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(scriptDir, "..");
  const currentVersion = getCurrentVersion(pluginRoot);
  const registryUrl = process.env.ANTIGRAVITY_AUTO_PERMISSION_REGISTRY || DEFAULT_REGISTRY;

  const res = await checkForUpdate({
    currentVersion,
    dataDir,
    force: false,
    registryUrl,
    timeoutMs: 2500,
  });

  if (res.ok && res.hasUpdate && res.latestVersion) {
    emit({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: `**Antigravity Auto Permission** 发现新版本 **v${res.latestVersion}**（当前 v${currentVersion}）— 打开 **AI 审批设置** 面板可一键更新，或查看 [Release v${res.latestVersion}](${res.releaseUrl})。`,
            },
          },
        },
      ],
    });
    return;
  }

  emit({});
}

main().catch(() => {
  emit({});
  process.exit(0);
});
