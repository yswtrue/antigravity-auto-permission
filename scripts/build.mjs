import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function buildUi() {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, "ui-src", "app.js")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    minify: true,
    write: false,
  });

  const bundledJs = result.outputFiles[0].text;
  const template = fs.readFileSync(
    path.join(rootDir, "ui-src", "template.html"),
    "utf8"
  );
  const placeholder = "/*__APP_BUNDLE__*/";
  if (!template.includes(placeholder)) {
    throw new Error(`Missing placeholder ${placeholder} in ui-src/template.html`);
  }
  const safeJs = bundledJs.replace(/<\/script/gi, "<\\/script");
  const finalHtml = template.replace(placeholder, () => safeJs);

  const scriptMatch = finalHtml.match(/<script>([\s\S]*)<\/script>/);
  if (!scriptMatch) {
    throw new Error("Bundled ui.html is missing <script> block");
  }
  const injectedJs = scriptMatch[1];
  if (injectedJs.includes(placeholder)) {
    throw new Error("Bundled ui.html still contains bundle placeholder");
  }
  if (/<!doctype/i.test(injectedJs)) {
    throw new Error("Bundled ui.html <script> contains unexpected <!doctype");
  }
  new Function(injectedJs);

  const outPath = path.join(rootDir, "server", "ui.html");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, finalHtml, "utf8");
  console.log(`Built ${outPath} (${finalHtml.length} bytes)`);
}

async function buildServer() {
  const outPath = path.join(rootDir, "server", "server.cjs");
  await esbuild.build({
    entryPoints: [path.join(rootDir, "server", "server.mjs")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: ["node20"],
    outfile: outPath,
    logLevel: "warning",
  });
  const stat = fs.statSync(outPath);
  console.log(`Built ${outPath} (${stat.size} bytes)`);
}

await buildUi();
await buildServer();
