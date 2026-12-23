#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let tag = "";
  let out = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tag" && argv[i + 1]) {
      tag = argv[++i].trim();
    } else if (a.startsWith("--tag=")) {
      tag = a.slice("--tag=".length).trim();
    } else if (a === "--out" && argv[i + 1]) {
      out = argv[++i].trim();
    } else if (a.startsWith("--out=")) {
      out = a.slice("--out=".length).trim();
    }
  }
  return { tag, out };
}

function git(args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(args) {
  try {
    return git(args);
  } catch {
    return "";
  }
}

function getRepoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = tryGit(["remote", "get-url", "origin"]);
  const m = url.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/i);
  return m ? m[1] : "yswtrue/antigravity-auto-permission";
}

function resolveCurrentTag(explicitTag) {
  if (explicitTag) return explicitTag;
  if (process.env.GITHUB_REF_NAME && /^v/i.test(process.env.GITHUB_REF_NAME)) {
    return process.env.GITHUB_REF_NAME;
  }
  const exact = tryGit(["describe", "--tags", "--exact-match"]);
  if (exact) return exact;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    if (pkg?.version) return `v${pkg.version}`;
  } catch {}
  return "HEAD";
}

function resolvePrevTag(currTag) {
  const fromDescribe = tryGit(["describe", "--tags", "--abbrev=0", `${currTag}^`]);
  if (fromDescribe && fromDescribe !== currTag) return fromDescribe;

  const allTags = tryGit(["tag", "--list", "v*", "--sort=-v:refname"])
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const t of allTags) {
    if (t !== currTag) return t;
  }
  return "";
}

function getCommits(prevTag, currTag) {
  const range = prevTag ? `${prevTag}..${currTag}` : currTag;
  const raw = tryGit(["log", range, "--no-merges", "--pretty=format:%h%x1f%s"]);
  if (!raw) return [];
  const all = raw
    .split(/\r?\n/)
    .map((line) => {
      const idx = line.indexOf("\x1f");
      if (idx < 0) return null;
      return {
        hash: line.slice(0, idx).trim(),
        subject: line.slice(idx + 1).trim(),
      };
    })
    .filter(Boolean);

  const filtered = all.filter((c) => !/^chore(?:\([^)]*\))?:\s*release\s+v?\d+\.\d+\.\d+/i.test(c.subject));
  return filtered.length > 0 ? filtered : all;
}

function categorize(commits) {
  const groups = {
    feat: [],
    fix: [],
    perf: [],
    chore: [],
    other: [],
  };
  for (const c of commits) {
    const s = c.subject;
    if (/^feat(?:\(.+\))?!?:/i.test(s)) groups.feat.push(c);
    else if (/^fix(?:\(.+\))?!?:/i.test(s)) groups.fix.push(c);
    else if (/^(?:perf|refactor)(?:\(.+\))?!?:/i.test(s)) groups.perf.push(c);
    else if (/^(?:chore|ci|docs|build|test)(?:\(.+\))?!?:/i.test(s)) groups.chore.push(c);
    else groups.other.push(c);
  }
  return groups;
}

function formatGroup(title, items) {
  if (!items || items.length === 0) return "";
  const lines = items.map((c) => `- ${c.subject} (${c.hash})`);
  return `### ${title}\n\n${lines.join("\n")}\n`;
}

function main() {
  const { tag: argTag, out } = parseArgs(process.argv.slice(2));
  const currTag = resolveCurrentTag(argTag);
  const prevTag = resolvePrevTag(currTag);
  const repoSlug = getRepoSlug();
  const commits = getCommits(prevTag, currTag);
  const groups = categorize(commits);

  const sections = [
    formatGroup("✨ Features", groups.feat),
    formatGroup("🐛 Bug Fixes", groups.fix),
    formatGroup("⚡ Performance & Refactor", groups.perf),
    formatGroup("🔧 Chores, CI & Docs", groups.chore),
    formatGroup("📦 Other Changes", groups.other),
  ].filter(Boolean);

  const parts = [];
  if (sections.length > 0) {
    parts.push("## What's Changed\n\n" + sections.join("\n"));
  } else {
    parts.push("## What's Changed\n\n- Maintenance release.\n");
  }

  parts.push(
    [
      "### Install / Update",
      "",
      "```bash",
      "npx antigravity-auto-permission install",
      "```",
      "",
    ].join("\n")
  );

  if (prevTag && currTag !== "HEAD") {
    parts.push(
      `**Full Changelog**: https://github.com/${repoSlug}/compare/${prevTag}...${currTag}\n`
    );
  }

  const markdown = parts.join("\n").trimEnd() + "\n";

  if (out) {
    const outPath = path.isAbsolute(out) ? out : path.resolve(process.cwd(), out);
    fs.writeFileSync(outPath, markdown, "utf8");
  } else {
    process.stdout.write(markdown);
  }
}

main();
