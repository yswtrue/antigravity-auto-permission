import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveAgyExecutable } from "./reviewer.mjs";

const execFileAsync = promisify(execFile);

export const PACKAGE_NAME = "antigravity-auto-permission";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
export const UPDATE_CACHE_FILENAME = "update-check.json";
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;

function parseSemver(version) {
  const clean = String(version || "")
    .trim()
    .replace(/^v/i, "")
    .split("+", 1)[0];
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const na = Number.parseInt(ai, 10);
      const nb = Number.parseInt(bi, 10);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

export function getCurrentVersion(pluginRoot) {
  if (!pluginRoot) return "0.0.0";
  for (const rel of ["plugin.json", "package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(pluginRoot, rel), "utf8"));
      if (typeof parsed?.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next manifest
    }
  }
  return "0.0.0";
}

function getUpdateCachePath(dataDir) {
  return path.join(dataDir, UPDATE_CACHE_FILENAME);
}

function readUpdateCache(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(getUpdateCachePath(dataDir), "utf8"));
  } catch {
    return null;
  }
}

function writeUpdateCache(dataDir, record) {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const cachePath = getUpdateCachePath(dataDir);
    const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, cachePath);
    try {
      fs.chmodSync(cachePath, 0o600);
    } catch {}
  } catch {
    // non-fatal
  }
}

function stripTrailingSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

function buildReleaseUrl(version) {
  return `https://github.com/yswtrue/${PACKAGE_NAME}/releases/tag/v${String(version || "").replace(/^v/i, "")}`;
}

export function verifyIntegrity(buffer, { integrity, shasum } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (typeof integrity === "string" && integrity.startsWith("sha512-")) {
    const expected = integrity.slice("sha512-".length).trim();
    const actual = crypto.createHash("sha512").update(buf).digest("base64");
    if (expected !== actual) {
      throw new Error(`SHA-512 校验失败 (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`);
    }
    return "sha512";
  }

  if (typeof shasum === "string" && shasum.trim()) {
    const expected = shasum.trim().toLowerCase();
    const actual = crypto.createHash("sha1").update(buf).digest("hex").toLowerCase();
    if (expected !== actual) {
      throw new Error(`SHA-1 校验失败 (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`);
    }
    return "sha1";
  }

  throw new Error("缺少 integrity / shasum 校验信息，已中止更新");
}

async function fetchPackageMeta(registryUrl, targetVersion = "latest", timeoutMs = 5000) {
  const base = stripTrailingSlash(registryUrl || DEFAULT_REGISTRY);
  const url = `${base}/${PACKAGE_NAME}/${encodeURIComponent(targetVersion)}`;
  const resp = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(`检查更新失败: HTTP ${resp.status}`);
  }
  const meta = await resp.json();
  if (!meta || typeof meta !== "object" || typeof meta.version !== "string") {
    throw new Error("npm registry 返回了无效的版本元数据");
  }
  return meta;
}

export async function checkForUpdate({
  currentVersion,
  dataDir,
  force = false,
  registryUrl = DEFAULT_REGISTRY,
  timeoutMs = 3000,
} = {}) {
  const curr = String(currentVersion || "0.0.0").trim();
  const reg = stripTrailingSlash(registryUrl || DEFAULT_REGISTRY);
  const now = Date.now();

  if (!force && dataDir) {
    const cached = readUpdateCache(dataDir);
    if (
      cached &&
      cached.ok === true &&
      cached.registryUrl === reg &&
      cached.currentVersion === curr &&
      typeof cached.checkedAt === "number" &&
      now - cached.checkedAt < UPDATE_CHECK_TTL_MS &&
      typeof cached.latestVersion === "string"
    ) {
      return {
        ...cached,
        hasUpdate: compareSemver(cached.latestVersion, curr) > 0,
        cached: true,
      };
    }
  }

  try {
    const meta = await fetchPackageMeta(reg, "latest", timeoutMs);
    const latestVersion = meta.version.trim();
    const hasUpdate = compareSemver(latestVersion, curr) > 0;
    const dist = meta.dist || {};
    const record = {
      ok: true,
      registryUrl: reg,
      currentVersion: curr,
      latestVersion,
      hasUpdate,
      tarballUrl: typeof dist.tarball === "string" ? dist.tarball : "",
      integrity: typeof dist.integrity === "string" ? dist.integrity : "",
      shasum: typeof dist.shasum === "string" ? dist.shasum : "",
      releaseUrl: buildReleaseUrl(latestVersion),
      checkedAt: now,
      cached: false,
      error: null,
    };
    if (dataDir) {
      writeUpdateCache(dataDir, record);
    }
    return record;
  } catch (err) {
    return {
      ok: false,
      registryUrl: reg,
      currentVersion: curr,
      latestVersion: null,
      hasUpdate: false,
      tarballUrl: "",
      integrity: "",
      shasum: "",
      releaseUrl: `https://github.com/yswtrue/${PACKAGE_NAME}/releases`,
      checkedAt: now,
      cached: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function applyUpdate({
  pluginRoot,
  dataDir,
  registryUrl = DEFAULT_REGISTRY,
  agyBin = "agy",
  targetVersion = "latest",
  timeoutMs = 30000,
} = {}) {
  const previousVersion = getCurrentVersion(pluginRoot);
  const reg = stripTrailingSlash(registryUrl || DEFAULT_REGISTRY);
  const meta = await fetchPackageMeta(reg, targetVersion, Math.min(timeoutMs, 10000));
  const updatedVersion = meta.version.trim();
  const dist = meta.dist || {};
  const tarballUrl = typeof dist.tarball === "string" ? dist.tarball.trim() : "";

  if (!tarballUrl) {
    throw new Error("npm 元数据缺少 tarball 下载地址");
  }

  const regOrigin = new URL(reg).origin;
  const tarOrigin = new URL(tarballUrl).origin;
  if (regOrigin !== tarOrigin) {
    throw new Error(`拒绝从非预期源下载更新包: ${tarOrigin} (expected ${regOrigin})`);
  }

  const resp = await fetch(tarballUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    throw new Error(`下载更新包失败: HTTP ${resp.status}`);
  }
  const arrayBuf = await resp.arrayBuffer();
  const tgzBuf = Buffer.from(arrayBuf);
  verifyIntegrity(tgzBuf, { integrity: dist.integrity, shasum: dist.shasum });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auto-perm-update-"));
  try {
    const tgzPath = path.join(tmpDir, "pkg.tgz");
    fs.writeFileSync(tgzPath, tgzBuf, { mode: 0o600 });

    await execFileAsync("tar", ["-xzf", tgzPath, "-C", tmpDir], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    });

    const extractedDir = path.join(tmpDir, "package");
    const manifestPath = path.join(extractedDir, "plugin.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error("更新包缺少 plugin.json，已中止安装");
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (manifest?.name !== PACKAGE_NAME) {
      throw new Error(`更新包名称不匹配: ${manifest?.name}`);
    }

    const bin = resolveAgyExecutable(agyBin, process.env);
    const execEnv = { ...process.env, AI_PERMISSION_GUARD_INTERNAL: "1" };

    try {
      await execFileAsync(bin, ["plugin", "uninstall", PACKAGE_NAME], {
        timeout: 20000,
        maxBuffer: 1024 * 1024,
        env: execEnv,
      });
    } catch {
      // ignore if not previously installed
    }

    await execFileAsync(bin, ["plugin", "install", extractedDir], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      env: execEnv,
    });

    if (dataDir) {
      writeUpdateCache(dataDir, {
        ok: true,
        registryUrl: reg,
        currentVersion: updatedVersion,
        latestVersion: updatedVersion,
        hasUpdate: false,
        tarballUrl,
        integrity: typeof dist.integrity === "string" ? dist.integrity : "",
        shasum: typeof dist.shasum === "string" ? dist.shasum : "",
        releaseUrl: buildReleaseUrl(updatedVersion),
        checkedAt: Date.now(),
        cached: false,
        error: null,
      });
    }

    return {
      ok: true,
      previousVersion,
      updatedVersion,
      needsReopen: true,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
