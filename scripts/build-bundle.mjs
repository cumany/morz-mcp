#!/usr/bin/env node
// Build a self-contained MCP server for releases and the morz-mcp skill.
// The npm package ships dist/*.js instead; this bundle is for users without npm.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(root, "bundle");
await mkdir(outdir, { recursive: true });

await build({
  entryPoints: [join(root, "index.ts")],
  outfile: join(outdir, "morz-mcp.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "eof",
  logLevel: "info",
});

const deps = ["@modelcontextprotocol/sdk", "zod"];
const parts = [
  "morz-mcp third-party notices",
  "",
  "This bundle includes the following MIT-licensed packages:",
  "",
];

for (const name of deps) {
  const pkg = JSON.parse(await readFile(join(root, "node_modules", name, "package.json"), "utf8"));
  const license = await readFile(join(root, "node_modules", name, "LICENSE"), "utf8");
  parts.push(`## ${name}@${pkg.version}`, "", license.trim(), "");
}

await writeFile(join(outdir, "THIRD_PARTY_NOTICES.txt"), `${parts.join("\n")}\n`, "utf8");
console.log(`wrote ${outdir}`);
