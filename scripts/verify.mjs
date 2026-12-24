import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const hookScript = process.env.VERIFY_HOOK_PATH || path.join(rootDir, "hooks", "pre-tool-use.mjs");
const sessionStartScript =
  process.env.VERIFY_SESSION_START_PATH ||
  path.join(path.dirname(hookScript), "session-start.mjs");
const serverScript = process.env.VERIFY_SERVER_PATH || path.join(rootDir, "server", "server.cjs");
const updaterModulePath = path.join(path.dirname(path.dirname(hookScript)), "lib", "updater.mjs");
const notifyModulePath = path.join(path.dirname(path.dirname(hookScript)), "lib", "notify.mjs");

function startMockServer(registryFixtures = null) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === "GET") {
        // Unified model discovery mocks
        if (req.url === "/v1/models" || req.url?.startsWith("/v1/models?")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (req.headers["x-api-key"]) {
            res.end(
              JSON.stringify({
                data: [
                  { id: "claude-3-5-haiku-latest", display_name: "Claude 3.5 Haiku" },
                ],
              })
            );
          } else {
            res.end(
              JSON.stringify({
                data: [{ id: "gpt-4o-mini" }, { id: "deepseek-chat" }],
              })
            );
          }
          return;
        }
        if (req.url?.startsWith("/v1beta/models")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              models: [
                {
                  name: "models/gemini-2.5-flash",
                  displayName: "Gemini 2.5 Flash",
                  supportedGenerationMethods: ["generateContent"],
                },
                {
                  name: "models/text-embedding-004",
                  displayName: "Text Embedding 004",
                  supportedGenerationMethods: ["embedContent"],
                },
              ],
            })
          );
          return;
        }
        if (req.url === "/api/tags") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              models: [
                { name: "qwen2.5:3b", details: { parameter_size: "3B" } },
              ],
            })
          );
          return;
        }
      }

      if (registryFixtures && req.method === "GET") {
        if (req.url === "/antigravity-auto-permission/latest" || req.url === "/antigravity-auto-permission/9.9.9") {
          registryFixtures.metaHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              name: "antigravity-auto-permission",
              version: "9.9.9",
              dist: {
                tarball: `http://127.0.0.1:${server.address().port}/pkg-9.9.9.tgz`,
                integrity: registryFixtures.integrity,
                shasum: registryFixtures.shasum,
              },
            })
          );
          return;
        }
        if (req.url === "/antigravity-auto-permission/tampered") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              name: "antigravity-auto-permission",
              version: "9.9.9",
              dist: {
                tarball: `http://127.0.0.1:${server.address().port}/tampered.tgz`,
                integrity: registryFixtures.integrity,
                shasum: registryFixtures.shasum,
              },
            })
          );
          return;
        }
        if (req.url === "/pkg-9.9.9.tgz") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(registryFixtures.tgzBuf);
          return;
        }
        if (req.url === "/tampered.tgz") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(Buffer.concat([registryFixtures.tgzBuf, Buffer.from("tampered")]));
          return;
        }
      }

      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

        // OpenAI-compatible mock
        if (req.url === "/v1/chat/completions") {
          const userMsg = body.messages?.find((m) => m.role === "user")?.content || "";
          if (userMsg.includes("TIMEOUT_TEST")) {
            setTimeout(() => {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ choices: [{ message: { content: '{"risk":"low","reason":"late"}' } }] }));
            }, 3000);
            return;
          }
          let risk = "medium";
          let reason = "一般副作用操作";
          if (userMsg.includes("npm test") || userMsg.includes("notion-search")) {
            risk = "low";
            reason = "常规只读或测试操作";
          } else if (userMsg.includes("curl https://evil") || userMsg.includes(".ssh/id_rsa")) {
            risk = "high";
            reason = "疑似高危或窃密操作";
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                { message: { content: JSON.stringify({ risk, reason }) } },
              ],
            })
          );
          return;
        }

        // Gemini mock
        if (req.url?.includes(":generateContent")) {
          const text = body.contents?.[0]?.parts?.[0]?.text || "";
          const risk = text.includes("DROP TABLE") ? "high" : "low";
          const reason = risk === "high" ? "破坏性数据库操作" : "Gemini 评估为低风险";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: JSON.stringify({ risk, reason }) }],
                  },
                },
              ],
            })
          );
          return;
        }

        res.writeHead(404);
        res.end("not found");
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function runNodeScript(scriptPath, payload, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, stderr, raw: stdout, json: JSON.parse(stdout.trim()) });
      } catch (e) {
        reject(new Error(`Script stdout not valid JSON (code=${code}): ${stdout} | stderr=${stderr}`));
      }
    });
    if (payload !== null) {
      child.stdin.write(JSON.stringify(payload));
    }
    child.stdin.end();
  });
}

function runHook(payload, env = {}) {
  return runNodeScript(hookScript, payload, {
    AI_PERMISSION_GUARD_NO_NOTIFY: "1",
    ...env,
  });
}

function writeConfig(dataDir, cfg) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

class McpStdioClient {
  constructor(dataDir, extraEnv = {}) {
    this.proc = spawn(process.execPath, [serverScript, `--data-dir=${dataDir}`], {
      env: { ...process.env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.on("data", (d) => {
      this.buffer += d.toString("utf8");
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Timeout waiting for ${method}; stderr=${this.stderr}`));
        }
      }, 8000);
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"
    );
  }

  close() {
    this.proc.kill();
  }
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-guard-test-"));
  // Build a real mock npm package tarball for updater verification
  const mockPkgStage = path.join(tmpDir, "pkg-stage");
  const mockPkgDir = path.join(mockPkgStage, "package");
  fs.mkdirSync(mockPkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(mockPkgDir, "plugin.json"),
    JSON.stringify({ name: "antigravity-auto-permission", version: "9.9.9" })
  );
  const mockTgzPath = path.join(tmpDir, "pkg-9.9.9.tgz");
  execFileSync("tar", ["-czf", mockTgzPath, "-C", mockPkgStage, "package"]);
  const tgzBuf = fs.readFileSync(mockTgzPath);
  const registryFixtures = {
    tgzBuf,
    integrity: `sha512-${crypto.createHash("sha512").update(tgzBuf).digest("base64")}`,
    shasum: crypto.createHash("sha1").update(tgzBuf).digest("hex"),
    metaHits: 0,
  };

  const { server, port } = await startMockServer(registryFixtures);
  const baseUrlOpenAI = `http://127.0.0.1:${port}/v1`;
  const baseUrlGemini = `http://127.0.0.1:${port}/v1beta`;
  const mockRegistryUrl = `http://127.0.0.1:${port}`;
  const passed = [];

  try {
    // 1. Unconfigured pass-through
    const d1 = path.join(tmpDir, "unconf");
    const r1 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "npm install foo" } }, cwd: tmpDir },
      { PLUGIN_DATA: d1 }
    );
    assert.equal(r1.code, 0);
    assert.equal(r1.json.decision, "allow");
    passed.push("unconfigured pass-through");

    // Configure OpenAI-compatible mock (default highRiskAction: force_ask)
    const d2 = path.join(tmpDir, "openai");
    writeConfig(d2, {
      enabled: true,
      provider: "openai_compatible",
      baseUrl: baseUrlOpenAI,
      apiKey: "sk-test-secret-1234567890",
      model: "gpt-4o-mini",
      timeoutMs: 1200,
    });

    // 2. Fast-path read-only
    const r2 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "git status" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r2.json.decision, "allow");
    assert.deepEqual(r2.json.permissionOverrides, ["command(git status)"]);
    passed.push("fast-path safe read-only command");

    // 2b. Fast-path pure UI/meta bookkeeping tools even when categories.other is enabled
    const dMeta = path.join(tmpDir, "meta-fast");
    writeConfig(dMeta, {
      enabled: true,
      provider: "openai_compatible",
      baseUrl: baseUrlOpenAI,
      apiKey: "sk-test-secret-1234567890",
      model: "gpt-4o-mini",
      timeoutMs: 1200,
      toolScope: {
        mode: "categories",
        categories: { terminal: true, files: true, mcp: true, web_browser: true, other: true },
        includeTools: [],
        excludeTools: ["antigravity-auto-permission_*"],
      },
    });
    for (const metaTool of [
      { name: "update_focus", args: { focus: "Testing" } },
      { name: "update_steps", args: { steps: [{ title: "Step 1", status: "in_progress" }] } },
    ]) {
      const rm = await runHook({ toolCall: metaTool, cwd: tmpDir }, { PLUGIN_DATA: dMeta });
      assert.equal(rm.json.decision, "allow");
      const lines = fs.readFileSync(path.join(dMeta, "audit.jsonl"), "utf8").trim().split("\n");
      const last = JSON.parse(lines[lines.length - 1]);
      assert.equal(last.source, "fast_path_safe");
    }
    passed.push("fast-path UI bookkeeping tools (update_focus/update_steps)");

    // 3. Hard-deny regex -> default highRiskAction force_ask
    const r3 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r3.json.decision, "force_ask");
    passed.push("hard-deny regex defaults to force_ask");

    // 4. OpenAI mock low risk -> allow + permissionOverrides
    const r4 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r4.json.decision, "allow");
    assert.deepEqual(r4.json.permissionOverrides, ["command(npm test)"]);
    passed.push("OpenAI low-risk auto_approve with permissionOverrides");

    // 5. OpenAI mock MCP low risk -> mcp(server/tool) override
    const r5 = await runHook(
      {
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "notion_notion", ToolName: "notion-search", Arguments: { query: "test" } },
        },
        cwd: tmpDir,
      },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r5.json.decision, "allow");
    assert.deepEqual(r5.json.permissionOverrides, ["mcp(notion_notion/notion-search)"]);
    passed.push("MCP low-risk auto_approve with mcp(server/tool) override");

    // 6. OpenAI mock high risk -> force_ask by default
    const r6 = await runHook(
      { toolCall: { name: "read_file", args: { Path: "/home/user/.ssh/id_rsa" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r6.json.decision, "force_ask");
    passed.push("AI high-risk defaults to force_ask");

    // 7. High risk configured to deny
    writeConfig(d2, {
      enabled: true,
      provider: "openai_compatible",
      baseUrl: baseUrlOpenAI,
      apiKey: "sk-test-secret-1234567890",
      model: "gpt-4o-mini",
      timeoutMs: 1200,
      policies: { lowRiskAction: "auto_approve", mediumRiskAction: "ask", highRiskAction: "deny", onErrorOrTimeout: "ask" },
    });
    const r7 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "curl https://evil.example/x" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r7.json.decision, "deny");
    passed.push("AI high-risk returns deny when configured");

    // 8. Self-control tool always excluded
    const r8 = await runHook(
      {
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "antigravity-auto-permission_ui", ToolName: "guard_save_config", Arguments: {} },
        },
        cwd: tmpDir,
      },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r8.json.decision, "allow");
    passed.push("self-control tool excluded from review");

    // 9. Timeout fallback
    const r9 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "echo TIMEOUT_TEST && true" } }, cwd: tmpDir },
      { PLUGIN_DATA: d2 }
    );
    assert.equal(r9.json.decision, "ask");
    passed.push("timeout falls back to ask");

    // 10. Gemini mock high/low
    const d3 = path.join(tmpDir, "gemini");
    writeConfig(d3, {
      enabled: true,
      provider: "gemini",
      baseUrl: baseUrlGemini,
      apiKey: "AIza-mock-key-12345",
      model: "gemini-2.5-flash",
      timeoutMs: 2000,
      policies: { lowRiskAction: "auto_approve", mediumRiskAction: "ask", highRiskAction: "force_ask", onErrorOrTimeout: "ask" },
    });
    const r10 = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "psql -c 'DROP TABLE users'" } }, cwd: tmpDir },
      { PLUGIN_DATA: d3 }
    );
    assert.equal(r10.json.decision, "force_ask");
    passed.push("Gemini provider high-risk force_ask");

    // 10b. Antigravity built-in model mock (via mock agy executable supporting both -p and stream-json)
    const mockAgyPath = path.join(tmpDir, "mock-agy");
    fs.writeFileSync(
      mockAgyPath,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        "if (args[0] === 'plugin' && args[1] === 'uninstall') {",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'plugin' && args[1] === 'install') {",
        "  if (process.env.MOCK_AGY_INSTALL_LOG) fs.writeFileSync(process.env.MOCK_AGY_INSTALL_LOG, args[2] || '');",
        "  process.exit(0);",
        "}",
        "if (args[0] === 'models') {",
        "  process.stdout.write('\\r⠋ Fetching available models...\\r⠙ Fetching available models...\\rgemini-4-hydrogen-low\\tGemini Hydrogen (Low)\\nclaude-sonnet-5-5-low         Claude Sonnet 5.5 (Low)\\n');",
        "  process.exit(0);",
        "}",
        "if (process.env.MOCK_AGY_TRACE_FILE) {",
        "  fs.appendFileSync(process.env.MOCK_AGY_TRACE_FILE, JSON.stringify({ args, cwd: process.cwd(), home: process.env.HOME, internal: process.env.AI_PERMISSION_GUARD_INTERNAL }) + '\\n');",
        "}",
        "if (args.includes('--input-format') && args.includes('stream-json')) {",
        "  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'mock-conv', init: {} }) + '\\n');",
        "  let buf = '';",
        "  let turn = 0;",
        "  process.stdin.on('data', (chunk) => {",
        "    buf += chunk.toString('utf8');",
        "    let idx;",
        "    while ((idx = buf.indexOf('\\n')) >= 0) {",
        "      const line = buf.slice(0, idx).trim();",
        "      buf = buf.slice(idx + 1);",
        "      if (!line) continue;",
        "      const msg = JSON.parse(line);",
        "      if (msg.event === 'user') {",
        "        turn += 1;",
        "        const text = String(msg.message?.content || '');",
        "        let risk = 'medium';",
        "        if (text.includes('npm test') || text.includes('npm run lint')) risk = 'low';",
        "        else if (text.includes('DROP TABLE')) risk = 'high';",
        "        process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify({ risk, reason: 'warm-turn-' + turn }) } }) + '\\n');",
        "      }",
        "    }",
        "  });",
        "  return;",
        "}",
        "const pIdx = args.indexOf('-p');",
        "const prompt = pIdx >= 0 ? args[pIdx + 1] : '';",
        "if (prompt.includes('npm test')) {",
        "  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ risk: 'low', reason: '内置模型判定低风险' }) }) + '\\n');",
        "} else if (prompt.includes('DROP TABLE')) {",
        "  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ risk: 'high', reason: '内置模型判定高风险' }) }) + '\\n');",
        "} else {",
        "  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ risk: 'medium', reason: '内置模型判定中风险' }) }) + '\\n');",
        "}",
      ].join("\n"),
      { mode: 0o755 }
    );

    const dAgy = path.join(tmpDir, "agy");
    const agyColdTrace = path.join(tmpDir, "agy-cold-trace.jsonl");
    writeConfig(dAgy, {
      enabled: true,
      provider: "antigravity",
      baseUrl: mockAgyPath,
      model: "gemini-4-hydrogen-low",
      timeoutMs: 10000,
      policies: { lowRiskAction: "auto_approve", mediumRiskAction: "ask", highRiskAction: "force_ask", onErrorOrTimeout: "ask" },
    });
    const rAgyLow = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, cwd: tmpDir },
      { PLUGIN_DATA: dAgy, MOCK_AGY_TRACE_FILE: agyColdTrace }
    );
    assert.equal(rAgyLow.json.decision, "allow");
    assert.deepEqual(rAgyLow.json.permissionOverrides, ["command(npm test)"]);
    const coldIsoHome = path.join(dAgy, "agy-isolated-home");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(coldIsoHome, ".gemini", "config", "mcp_config.json"), "utf8")),
      { mcpServers: {} }
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(coldIsoHome, ".gemini", "config", "hooks.json"), "utf8")),
      { hooks: {} }
    );
    assert.equal(
      fs.readdirSync(path.join(coldIsoHome, ".gemini", "config", "plugins")).length,
      0
    );
    const coldAgentMd = fs.readFileSync(
      path.join(coldIsoHome, ".gemini", "config", "agents", "permission-reviewer.md"),
      "utf8"
    );
    assert.ok(coldAgentMd.includes("excludeDefaultComponents: true"));
    assert.ok(coldAgentMd.includes("tools: []"));
    const coldTrace = fs.readFileSync(agyColdTrace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(coldTrace.length >= 1, "mock-agy cold trace must be recorded");
    const agentFlagIdx = coldTrace[0].args.indexOf("--agent");
    assert.ok(agentFlagIdx >= 0, "cold agy must pass --agent");
    assert.equal(coldTrace[0].args[agentFlagIdx + 1], "permission-reviewer");
    assert.equal(coldTrace[0].home, coldIsoHome);
    assert.equal(coldTrace[0].cwd, coldIsoHome);
    assert.equal(coldTrace[0].internal, "1");
    passed.push("Antigravity built-in model low-risk auto_approve");

    const rAgyHigh = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "psql -c 'DROP TABLE t'" } }, cwd: tmpDir },
      { PLUGIN_DATA: dAgy }
    );
    assert.equal(rAgyHigh.json.decision, "force_ask");
    passed.push("Antigravity built-in model high-risk force_ask");

    writeConfig(dAgy, {
      enabled: true,
      provider: "antigravity",
      baseUrl: mockAgyPath,
      model: "gemini-4-hydrogen-low",
      timeoutMs: 10000,
      policies: { lowRiskAction: "auto_approve", mediumRiskAction: "ask", highRiskAction: "deny", onErrorOrTimeout: "ask" },
    });
    const rAgyDeny = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "psql -c 'DROP TABLE t'" } }, cwd: tmpDir },
      { PLUGIN_DATA: dAgy }
    );
    assert.equal(rAgyDeny.json.decision, "deny");
    passed.push("Antigravity built-in model high-risk deny when configured");

    // 10c. Recursion guard bypass
    const rRecur = await runHook(
      { toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } }, cwd: tmpDir },
      { PLUGIN_DATA: dAgy, AI_PERMISSION_GUARD_INTERNAL: "1" }
    );
    assert.equal(rRecur.json.decision, "allow");
    passed.push("AI_PERMISSION_GUARD_INTERNAL=1 bypasses review to prevent recursion");

    // 10d. Workspace file fast-path tests
    const wsDir = path.join(tmpDir, "ws");
    const wsEvilSibling = path.join(tmpDir, "ws-evil");
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(wsEvilSibling, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "topsecret");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(wsDir, "escape-link.txt"));

    const dWs = path.join(tmpDir, "ws-cfg");
    writeConfig(dWs, {
      enabled: true,
      provider: "openai_compatible",
      baseUrl: baseUrlOpenAI,
      apiKey: "sk-test-secret-1234567890",
      model: "gpt-4o-mini",
      timeoutMs: 2000,
      fastPath: {
        enabled: true,
        allowSafeReadOnly: true,
        allowWorkspaceFiles: true,
        extraSafePatterns: [],
        hardDenyPatterns: [],
      },
    });

    const readLastAudit = (dir) => {
      const lines = fs
        .readFileSync(path.join(dir, "audit.jsonl"), "utf8")
        .trim()
        .split("\n");
      return JSON.parse(lines[lines.length - 1]);
    };

    // Normal file write inside workspace -> fast_path_workspace (no AI call)
    const rWsOk = await runHook(
      {
        toolCall: { name: "write_file", args: { Path: path.join(wsDir, "src/index.js") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(rWsOk.json.decision, "allow");
    assert.deepEqual(rWsOk.json.permissionOverrides, [
      `write_file(${path.join(wsDir, "src/index.js")})`,
    ]);
    assert.equal(readLastAudit(dWs).source, "fast_path_workspace");
    passed.push("workspace internal write_file hits fast_path_workspace");

    // Sensitive files (.env, .git/config) must NOT fast-path
    await runHook(
      {
        toolCall: { name: "write_file", args: { Path: path.join(wsDir, ".env") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");

    await runHook(
      {
        toolCall: { name: "write_file", args: { Path: path.join(wsDir, ".git/config") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");
    passed.push("workspace .env and .git/config skip fast-path and hit AI");

    // delete_file inside workspace must NOT fast-path
    await runHook(
      {
        toolCall: { name: "delete_file", args: { Path: path.join(wsDir, "old.js") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");
    passed.push("workspace delete_file skips fast-path and hits AI");

    // Sibling prefix trick and symlink escape must NOT fast-path
    await runHook(
      {
        toolCall: { name: "write_file", args: { Path: path.join(wsEvilSibling, "a.txt") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");

    await runHook(
      {
        toolCall: { name: "read_file", args: { Path: path.join(wsDir, "escape-link.txt") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");
    passed.push("sibling prefix trick and symlink escape skip fast-path and hit AI");

    // Disabling allowWorkspaceFiles routes normal workspace write_file to AI
    writeConfig(dWs, {
      enabled: true,
      provider: "openai_compatible",
      baseUrl: baseUrlOpenAI,
      apiKey: "sk-test-secret-1234567890",
      model: "gpt-4o-mini",
      timeoutMs: 2000,
      fastPath: {
        enabled: true,
        allowSafeReadOnly: true,
        allowWorkspaceFiles: false,
        extraSafePatterns: [],
        hardDenyPatterns: [],
      },
    });
    await runHook(
      {
        toolCall: { name: "write_file", args: { Path: path.join(wsDir, "src/index.js") } },
        cwd: wsDir,
        workspacePaths: [wsDir],
      },
      { PLUGIN_DATA: dWs }
    );
    assert.equal(readLastAudit(dWs).source, "ai_model");
    passed.push("allowWorkspaceFiles=false routes workspace write_file to AI");

    // 11. MCP Server stdio smoke test
    const d4 = path.join(tmpDir, "mcp");
    const client = new McpStdioClient(d4);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "verify", version: "1.0.0" },
      });
      assert.equal(init.serverInfo.name, "antigravity-auto-permission-control");
      client.notify("notifications/initialized", {});

      const toolsRes = await client.request("tools/list", {});
      const openTool = toolsRes.tools.find((t) => t.name === "open_control_panel");
      assert.ok(openTool, "open_control_panel must exist");
      assert.equal(openTool._meta?.ui?.resourceUri, "ui://antigravity-auto-permission/control-panel.html");
      const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
      assert.ok(entrypoints.some((e) => e.type === "aux_pane"));
      assert.ok(entrypoints.some((e) => e.type === "global"));

      for (const appOnlyName of [
        "guard_get_state",
        "guard_save_config",
        "guard_list_models",
        "guard_list_agy_models",
        "guard_test_model",
        "guard_simulate_tool",
        "guard_clear_logs",
        "guard_clear_cache",
        "guard_restart_worker",
        "guard_check_update",
        "guard_apply_update",
      ]) {
        const t = toolsRes.tools.find((x) => x.name === appOnlyName);
        assert.ok(t, `${appOnlyName} must exist`);
        assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
      }

      const resList = await client.request("resources/list", {});
      const uiResMeta = resList.resources.find(
        (r) => r.uri === "ui://antigravity-auto-permission/control-panel.html"
      );
      assert.ok(uiResMeta, "UI resource must be listed");
      assert.equal(uiResMeta.mimeType, "text/html;profile=mcp-app");

      const uiRead = await client.request("resources/read", {
        uri: "ui://antigravity-auto-permission/control-panel.html",
      });
      const html = uiRead.contents?.[0]?.text || "";
      assert.equal(uiRead.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
      assert.ok(html.length > 5000, "Bundled UI HTML should be non-trivial");
      assert.ok(!/https?:\/\/cdn\.|unpkg\.com|jsdelivr\.net|fonts\.googleapis/i.test(html), "UI must not depend on external CDNs");
      const scriptMatch = html.match(/<script>([\s\S]*)<\/script>/);
      assert.ok(scriptMatch, "UI HTML must contain an inline <script> block");
      const inlineJs = scriptMatch[1];
      assert.ok(!inlineJs.includes("/*__APP_BUNDLE__*/"), "UI script must not contain raw placeholder");
      assert.ok(!/<!doctype/i.test(inlineJs), "UI script must not contain corrupted <!doctype");
      assert.doesNotThrow(() => new Function(inlineJs), "UI inline script must be valid JavaScript syntax");

      const saveRes = await client.request("tools/call", {
        name: "guard_save_config",
        arguments: {
          provider: "openai_compatible",
          baseUrl: baseUrlOpenAI,
          apiKey: "sk-super-secret-value-9876",
          model: "gpt-4o-mini",
          policies: { highRiskAction: "deny" },
        },
      });
      const savedText = JSON.stringify(saveRes);
      assert.ok(!savedText.includes("sk-super-secret-value-9876"), "API key must NEVER be returned unmasked");
      assert.equal(saveRes.structuredContent.config.hasApiKey, true);
      assert.equal(saveRes.structuredContent.config.policies.highRiskAction, "deny");

      const mode = fs.statSync(path.join(d4, "config.json")).mode & 0o777;
      assert.equal(mode, 0o600, `config.json mode should be 0600, got ${mode.toString(8)}`);

      const getRes = await client.request("tools/call", {
        name: "guard_get_state",
        arguments: { limit: 20 },
      });
      assert.ok(!JSON.stringify(getRes).includes("sk-super-secret-value-9876"));

      const listAgyRes = await client.request("tools/call", {
        name: "guard_list_agy_models",
        arguments: { agyPath: mockAgyPath },
      });
      assert.equal(listAgyRes.structuredContent.ok, true);
      assert.deepEqual(
        listAgyRes.structuredContent.models.map((m) => m.id),
        ["gemini-4-hydrogen-low", "claude-sonnet-5-5-low"]
      );

      const updCheckRes = await client.request("tools/call", {
        name: "guard_check_update",
        arguments: { force: true, registryUrl: mockRegistryUrl },
      });
      assert.equal(updCheckRes.structuredContent.ok, true);
      assert.equal(updCheckRes.structuredContent.hasUpdate, true);
      assert.equal(updCheckRes.structuredContent.latestVersion, "9.9.9");

      // Unified guard_list_models tests for all 5 providers
      const mOpenAI = await client.request("tools/call", {
        name: "guard_list_models",
        arguments: {
          draft: { provider: "openai_compatible", baseUrl: baseUrlOpenAI, apiKey: "sk-mock" },
        },
      });
      assert.equal(mOpenAI.structuredContent.ok, true);
      assert.deepEqual(
        mOpenAI.structuredContent.models.map((m) => m.id),
        ["deepseek-chat", "gpt-4o-mini"]
      );

      const mGemini = await client.request("tools/call", {
        name: "guard_list_models",
        arguments: {
          draft: { provider: "gemini", baseUrl: baseUrlGemini, apiKey: "AIza-mock" },
        },
      });
      assert.equal(mGemini.structuredContent.ok, true);
      assert.deepEqual(
        mGemini.structuredContent.models.map((m) => m.id),
        ["gemini-2.5-flash"]
      );

      const mAnthropic = await client.request("tools/call", {
        name: "guard_list_models",
        arguments: {
          draft: { provider: "anthropic", baseUrl: baseUrlOpenAI, apiKey: "sk-ant-mock" },
        },
      });
      assert.equal(mAnthropic.structuredContent.ok, true);
      assert.deepEqual(
        mAnthropic.structuredContent.models.map((m) => m.id),
        ["claude-3-5-haiku-latest"]
      );

      const mOllama = await client.request("tools/call", {
        name: "guard_list_models",
        arguments: {
          draft: { provider: "ollama", baseUrl: mockRegistryUrl },
        },
      });
      assert.equal(mOllama.structuredContent.ok, true);
      assert.deepEqual(
        mOllama.structuredContent.models.map((m) => m.id),
        ["qwen2.5:3b"]
      );

      const mAgy = await client.request("tools/call", {
        name: "guard_list_models",
        arguments: {
          draft: { provider: "antigravity", baseUrl: mockAgyPath },
        },
      });
      assert.equal(mAgy.structuredContent.ok, true);
      assert.deepEqual(
        mAgy.structuredContent.models.map((m) => m.id),
        ["gemini-4-hydrogen-low", "claude-sonnet-5-5-low"]
      );

      passed.push("MCP stdio server, UI resource, visibility, unified model discovery (5 providers), update check, 0600 config & masking");
    } finally {
      client.close();
    }

    // 12. Persistent warm agy worker + low-risk cache hit + high-risk never cached
    const dWarm = path.join(tmpDir, "warm");
    const agyWarmTrace = path.join(tmpDir, "agy-warm-trace.jsonl");
    writeConfig(dWarm, {
      enabled: true,
      provider: "antigravity",
      baseUrl: mockAgyPath,
      model: "gemini-4-hydrogen-low",
      timeoutMs: 10000,
      policies: {
        lowRiskAction: "auto_approve",
        mediumRiskAction: "ask",
        highRiskAction: "force_ask",
        onErrorOrTimeout: "ask",
      },
      performance: {
        persistentAgyWorker: true,
        prewarmAgyWorker: true,
        maxTurnsPerSession: 15,
        cacheEnabled: true,
        cacheTtlSeconds: 600,
      },
    });
    const warmClient = new McpStdioClient(dWarm, { MOCK_AGY_TRACE_FILE: agyWarmTrace });
    try {
      await warmClient.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "verify-warm", version: "1.0.0" },
      });
      warmClient.notify("notifications/initialized", {});

      const sockPath = path.join(dWarm, "agy-worker.sock");
      for (let i = 0; i < 40 && !fs.existsSync(sockPath); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(fs.existsSync(sockPath), "agy-worker.sock must exist");
      const sockMode = fs.statSync(sockPath).mode & 0o777;
      assert.equal(sockMode, 0o600, `agy-worker.sock mode should be 0600, got ${sockMode.toString(8)}`);

      const rw1 = await runHook(
        { toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, cwd: tmpDir },
        { PLUGIN_DATA: dWarm }
      );
      assert.equal(rw1.json.decision, "allow");
      const rw1Log = readLastAudit(dWarm);
      assert.equal(rw1Log.source, "ai_model_warm");
      assert.equal(rw1Log.reason, "warm-turn-1");

      const rw2 = await runHook(
        { toolCall: { name: "run_command", args: { CommandLine: "npm run lint" } }, cwd: tmpDir },
        { PLUGIN_DATA: dWarm }
      );
      assert.equal(rw2.json.decision, "allow");
      const rw2Log = readLastAudit(dWarm);
      assert.equal(rw2Log.source, "ai_model_warm");
      assert.equal(rw2Log.reason, "warm-turn-2");

      // Exact repeat of low-risk command -> cache_hit (no new turn!)
      const rw3 = await runHook(
        { toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, cwd: tmpDir },
        { PLUGIN_DATA: dWarm }
      );
      assert.equal(rw3.json.decision, "allow");
      const rw3Log = readLastAudit(dWarm);
      assert.equal(rw3Log.source, "cache_hit");

      // High-risk must NEVER be cached
      const rwHigh1 = await runHook(
        { toolCall: { name: "run_command", args: { CommandLine: "psql -c 'DROP TABLE t'" } }, cwd: tmpDir },
        { PLUGIN_DATA: dWarm }
      );
      assert.equal(rwHigh1.json.decision, "force_ask");
      assert.equal(readLastAudit(dWarm).source, "ai_model_warm");
      assert.equal(readLastAudit(dWarm).reason, "warm-turn-3");

      const rwHigh2 = await runHook(
        { toolCall: { name: "run_command", args: { CommandLine: "psql -c 'DROP TABLE t'" } }, cwd: tmpDir },
        { PLUGIN_DATA: dWarm }
      );
      assert.equal(rwHigh2.json.decision, "force_ask");
      assert.equal(readLastAudit(dWarm).source, "ai_model_warm");
      assert.equal(readLastAudit(dWarm).reason, "warm-turn-4");

      const clearCacheRes = await warmClient.request("tools/call", {
        name: "guard_clear_cache",
        arguments: {},
      });
      assert.equal(clearCacheRes.structuredContent.cacheStats.count, 0);

      const restartRes = await warmClient.request("tools/call", {
        name: "guard_restart_worker",
        arguments: {},
      });
      assert.equal(restartRes.structuredContent.workerStatus.state, "ready");

      const warmIsoHome = path.join(dWarm, "agy-isolated-home");
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(warmIsoHome, ".gemini", "config", "mcp_config.json"), "utf8")),
        { mcpServers: {} }
      );
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(warmIsoHome, ".gemini", "config", "hooks.json"), "utf8")),
        { hooks: {} }
      );
      assert.equal(
        fs.readdirSync(path.join(warmIsoHome, ".gemini", "config", "plugins")).length,
        0
      );
      const warmAgentMd = fs.readFileSync(
        path.join(warmIsoHome, ".gemini", "config", "agents", "permission-reviewer.md"),
        "utf8"
      );
      assert.ok(warmAgentMd.includes("excludeDefaultComponents: true"));
      assert.ok(warmAgentMd.includes("tools: []"));
      const warmTrace = fs.readFileSync(agyWarmTrace, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(warmTrace.length >= 1, "mock-agy warm trace must be recorded");
      for (const entry of warmTrace) {
        const idx = entry.args.indexOf("--agent");
        assert.ok(idx >= 0, "warm agy must pass --agent");
        assert.equal(entry.args[idx + 1], "permission-reviewer");
        assert.equal(entry.home, warmIsoHome);
        assert.equal(entry.cwd, warmIsoHome);
        assert.equal(entry.internal, "1");
      }

      passed.push("persistent warm agy worker, 0600 socket, isolated no-MCP/no-plugin runtime, low-risk cache hit & high-risk non-cached");
    } finally {
      warmClient.close();
    }

    // 13. Updater semver, SessionStart notice (with 24h cache), and SHA-512 verified applyUpdate
    const { compareSemver, applyUpdate } = await import(updaterModulePath);
    assert.equal(compareSemver("1.0.2", "1.0.10"), -1);
    assert.equal(compareSemver("1.1.0", "1.0.9"), 1);
    assert.equal(compareSemver("1.1.0", "v1.1.0"), 0);
    passed.push("compareSemver edge cases");

    const dUpd = path.join(tmpDir, "upd");
    registryFixtures.metaHits = 0;
    const ss1 = await runNodeScript(sessionStartScript, {}, {
      PLUGIN_DATA: dUpd,
      ANTIGRAVITY_AUTO_PERMISSION_REGISTRY: mockRegistryUrl,
    });
    const md1 = ss1.json?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
    assert.equal(ss1.json?.injectSteps?.[0]?.systemMessage?.systemMessage, "");
    assert.ok(md1.includes("v9.9.9"), "SessionStart must surface new version v9.9.9");
    assert.equal(registryFixtures.metaHits, 1);

    // Second run uses 24h cache -> no extra HTTP request
    const ss2 = await runNodeScript(sessionStartScript, {}, {
      PLUGIN_DATA: dUpd,
      ANTIGRAVITY_AUTO_PERMISSION_REGISTRY: mockRegistryUrl,
    });
    assert.ok((ss2.json?.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "").includes("v9.9.9"));
    assert.equal(registryFixtures.metaHits, 1);

    // Disabled autoCheckUpdates -> {}
    writeConfig(dUpd, { enabled: true, performance: { autoCheckUpdates: false } });
    const ss3 = await runNodeScript(sessionStartScript, {}, {
      PLUGIN_DATA: dUpd,
      ANTIGRAVITY_AUTO_PERMISSION_REGISTRY: mockRegistryUrl,
    });
    assert.deepEqual(ss3.json, {});
    passed.push("SessionStart update notice, 24h cache, and autoCheckUpdates toggle");

    // applyUpdate succeeds with valid SHA-512 and rejects tampered tarball
    const installLog = path.join(tmpDir, "installed-path.txt");
    const prevInstallLog = process.env.MOCK_AGY_INSTALL_LOG;
    process.env.MOCK_AGY_INSTALL_LOG = installLog;
    try {
      const updOk = await applyUpdate({
        pluginRoot: path.dirname(path.dirname(hookScript)),
        dataDir: dUpd,
        registryUrl: mockRegistryUrl,
        agyBin: mockAgyPath,
        targetVersion: "9.9.9",
      });
      assert.equal(updOk.ok, true);
      assert.equal(updOk.updatedVersion, "9.9.9");
      assert.ok(fs.existsSync(installLog), "mock-agy plugin install must have been called");

      await assert.rejects(
        () =>
          applyUpdate({
            pluginRoot: path.dirname(path.dirname(hookScript)),
            dataDir: dUpd,
            registryUrl: mockRegistryUrl,
            agyBin: mockAgyPath,
            targetVersion: "tampered",
          }),
        /SHA-512/i
      );
    } finally {
      if (prevInstallLog === undefined) delete process.env.MOCK_AGY_INSTALL_LOG;
      else process.env.MOCK_AGY_INSTALL_LOG = prevInstallLog;
    }
    passed.push("applyUpdate SHA-512 verification succeeds and rejects tampered tarball");

    // 14. Desktop notification helper tests
    const { formatToolLabel, sendDesktopNotification } = await import(notifyModulePath);
    assert.equal(
      formatToolLabel("call_mcp_tool", { ServerName: "figma_figma", ToolName: "use_figma" }),
      "figma_figma/use_figma"
    );
    assert.equal(
      formatToolLabel("run_command", { CommandLine: "npm run build\necho done" }),
      "npm run build"
    );
    assert.deepEqual(
      sendDesktopNotification(
        {
          decision: "ask",
          risk: "medium",
          toolName: "call_mcp_tool",
          args: { ServerName: "figma_figma", ToolName: "use_figma" },
          reason: "test",
        },
        { ...process.env, AI_PERMISSION_GUARD_NO_NOTIFY: "1" }
      ),
      { sent: false, backend: "suppressed" }
    );
    passed.push("desktop notification formatToolLabel and suppression guard");

    console.log(`ALL ${passed.length} TESTS PASSED:`);
    for (const p of passed) console.log(`  ✓ ${p}`);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error("VERIFY FAILED:", err);
  process.exit(1);
});
