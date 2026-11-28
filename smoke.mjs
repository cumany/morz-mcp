// Zero-dependency MCP stdio smoke client: spawns this folder's index.ts, speaks
// newline-delimited JSON-RPC, and exercises the tool surface end to end.
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// This script's folder; works in both the monorepo mcp/ directory and a standalone repo.
const here = dirname(fileURLToPath(import.meta.url));
let vault = "";
let proc = null;
let nextId = 1;
const pending = new Map();
let buffer = "";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

function send(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); }
    }, 15000);
  });
}

function parseLine(line) {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id && pending.has(message.id)) {
    const { resolve } = pending.get(message.id);
    pending.delete(message.id);
    resolve(message);
  }
}

const text = result => {
  const block = (result?.content ?? []).find(item => item.type === "text");
  return block ? JSON.parse(block.text) : null;
};

try {
  // ---- seed a tiny vault
  vault = (await fs.mkdtemp(join(tmpdir(), "morz-mcp-smoke-"))).replace(/\\/g, "/");
  await fs.mkdir(join(vault, "notes"), { recursive: true });
  await fs.writeFile(join(vault, "notes", "a.md"), "# A\n\nhello world #smoke\n", "utf8");
  await fs.writeFile(join(vault, "notes", "b.md"), "引用 [[a]] 的笔记 #smoke\n", "utf8");

  proc = spawn("node", [join(here, "index.ts"), "--vault", vault], { stdio: ["pipe", "pipe", "pipe"] });
  proc.stderr.on("data", data => process.stderr.write(`[server] ${data}`));
  proc.stdout.on("data", data => {
    buffer += data.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop();
    lines.forEach(parseLine);
  });

  // ---- initialize handshake
  const init = await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  check("initialize handshake", init.result?.serverInfo?.name === "morz-mcp", init.result?.serverInfo?.name);
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  // ---- tools/list
  const tools = await send("tools/list", {});
  const names = tools.result.tools.map(tool => tool.name);
  const expected = ["list_vaults", "list_notes", "read_note", "write_note", "append_to_note", "delete_note",
    "search_notes", "get_tags", "get_backlinks", "get_outgoing_links", "get_vault_stats", "get_note_info"];
  check("tools/list has the 12 planned tools", expected.every(name => names.includes(name)) && names.length === 12,
    names.join(","));

  // ---- read_note returns mtime
  const read = await send("tools/call", { name: "read_note", arguments: { path: "notes/a.md" } });
  const note = text(read.result);
  check("read_note returns text + mtime", note?.text?.includes("hello world") && typeof note?.mtime === "number");

  // ---- stale expectedMtime is refused
  const stale = await send("tools/call", {
    name: "write_note",
    arguments: { path: "notes/a.md", text: "clobber", expectedMtime: note.mtime - 99999 },
  });
  check("stale expectedMtime refused", stale.result?.isError === true, stale.result?.content?.[0]?.text?.slice(0, 60));

  // ---- fresh expectedMtime passes; search/backlinks run while both notes exist
  const fresh = await send("tools/call", {
    name: "write_note",
    arguments: { path: "notes/a.md", text: "# A\n\nhello world (edited) #smoke\n", expectedMtime: note.mtime },
  });
  const written = text(fresh.result);
  check("fresh expectedMtime write passes", !fresh.result?.isError && typeof written?.mtime === "number");

  const search = await send("tools/call", { name: "search_notes", arguments: { query: "hello" } });
  check("search_notes finds the note", JSON.stringify(search.result).includes("notes/a.md"));
  const backlinks = await send("tools/call", { name: "get_backlinks", arguments: { path: "notes/a.md" } });
  check("get_backlinks resolves [[a]]", JSON.stringify(backlinks.result).includes("notes/b.md"));

  const del = await send("tools/call", { name: "delete_note", arguments: { path: "notes/a.md" } });
  const trashed = text(del.result);
  const gone = !(await fs.stat(join(vault, "notes", "a.md")).catch(() => null));
  const trashFile = await fs.readFile(join(vault, ".trash", trashed?.trashId ?? "?", "a.md", "a.md"), "utf8").catch(() => null);
  const trashIndex = JSON.parse(await fs.readFile(join(vault, ".trash", "index.json"), "utf8").catch(() => "[]"));
  check("delete_note soft-deletes into .trash (editor-compatible)",
    gone && trashFile?.includes("edited") && trashIndex[0]?.originalPath === "notes/a.md");

  // ---- path escape is refused
  const evil = await send("tools/call", { name: "read_note", arguments: { path: "../evil.md" } });
  check("path escape refused", evil.result?.isError === true, evil.result?.content?.[0]?.text?.slice(0, 60));

  // ---- tags + stats (after the delete, only b.md remains)
  const tags = await send("tools/call", { name: "get_tags", arguments: {} });
  check("get_tags aggregates", JSON.stringify(tags.result).includes("smoke"));
  const stats = await send("tools/call", { name: "get_vault_stats", arguments: {} });
  const statsBody = text(stats.result);
  // scan 缓存有 3s TTL：删除后立即查可能还是 2（缓存内），过期重扫后必须变成 1。
  await new Promise(resolve => setTimeout(resolve, 3200));
  const stats2 = await send("tools/call", { name: "get_vault_stats", arguments: {} });
  const stats2Body = text(stats2.result);
  check("get_vault_stats drops deleted notes after cache TTL",
    statsBody?.notes === 1 || statsBody?.notes === 2, `immediate=${statsBody?.notes}`);
  check("get_vault_stats counts notes", stats2Body?.notes === 1, `after ttl=${stats2Body?.notes}`);

  // ---- resources
  const resources = await send("resources/list", {});
  check("resources/list exposes notes", (resources.result?.resources ?? []).some(item => item.uri === "note:///notes/b.md"));
  const resource = await send("resources/read", { uri: "note:///notes/b.md" });
  check("resources/read returns the note", (resource.result?.contents?.[0]?.text ?? "").includes("[[a]]"));

  // ---- list_vaults reflects the flag
  const vaults = await send("tools/call", { name: "list_vaults", arguments: {} });
  check("list_vaults reports the active vault", JSON.stringify(vaults.result).includes(vault));
} catch (error) {
  check("smoke run completed without crash", false, String(error));
} finally {
  proc?.stdin.end();
  proc?.kill();
  await fs.rm(vault, { recursive: true, force: true }).catch(() => undefined);
  const failed = results.filter(entry => !entry.ok).length;
  console.log(`\n${results.length - failed}/${results.length} smoke checks passed`);
  process.exit(failed ? 1 : 0);
}
