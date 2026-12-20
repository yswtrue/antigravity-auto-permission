#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const PLUGIN_NAME = "antigravity-auto-permission";

const cmd = (process.argv[2] || "install").trim().toLowerCase();

function runAgy(args) {
  const res = spawnSync("agy", args, { stdio: "inherit" });
  if (res.error) {
    if (res.error.code === "ENOENT") {
      console.error("错误：未找到 agy CLI，请先安装 Antigravity CLI 并确保 agy 在 PATH 中。");
    } else {
      console.error(`执行 agy 失败：${res.error.message}`);
    }
    process.exit(1);
  }
  process.exit(res.status ?? 0);
}

if (cmd === "help" || cmd === "-h" || cmd === "--help") {
  console.log(`Antigravity Auto Permission Installer

用法:
  npx antigravity-auto-permission [install]    安装/更新插件到 Antigravity
  npx antigravity-auto-permission uninstall    从 Antigravity 卸载插件
  npx antigravity-auto-permission validate     使用 agy plugin validate --strict 校验
  npx antigravity-auto-permission path         输出插件包本地目录路径
  npx antigravity-auto-permission --help       显示帮助信息
`);
  process.exit(0);
}

if (cmd === "path") {
  console.log(pkgRoot);
  process.exit(0);
}

if (cmd === "install") {
  console.log(`正在从 ${pkgRoot} 安装 ${PLUGIN_NAME}...`);
  runAgy(["plugin", "install", pkgRoot]);
} else if (cmd === "uninstall") {
  console.log(`正在卸载 ${PLUGIN_NAME}...`);
  runAgy(["plugin", "uninstall", PLUGIN_NAME]);
} else if (cmd === "validate") {
  runAgy(["plugin", "validate", pkgRoot, "--strict"]);
} else {
  console.error(`未知命令：${cmd}。使用 --help 查看用法。`);
  process.exit(1);
}
