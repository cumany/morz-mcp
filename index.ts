#!/usr/bin/env node
// morz-mcp — MCP server exposing a Morz vault to AI clients.
//
// The only file that knows about MCP: lib/ stays shell-agnostic so a CLI can
// reuse it later. Vault discovery order: --vault argument > MORZ_VAULT env >
// the manifest the desktop app writes to its config dir
// (<appDataDir>/com.morz.editor/morz.json). Everything on stdout belongs to
// the MCP transport — diagnostics go to stderr only.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Vault, VaultError } from "./lib/vault.ts";
import { PathError } from "./lib/paths.ts";
import { moveToTrash } from "./lib/trash.ts";
import { VaultScan } from "./lib/scan.ts";
import { noteTitle } from "./lib/markdown.ts";
import { basename } from "./lib/normalize.ts";

const MANIFEST_NAME = "com.morz.editor/morz.json";

interface ManifestVault { id: string; root: string; name?: string; lastOpened?: number }
interface Manifest { version?: number; activeVault?: string | null; vaults?: ManifestVault[] }

function manifestCandidates(): string[] {
  const paths: string[] = [];
  if (process.env.APPDATA) paths.push(`${process.env.APPDATA}/${MANIFEST_NAME}`);
  paths.push(`${homedir()}/Library/Application Support/${MANIFEST_NAME}`);
  paths.push(`${process.env.XDG_CONFIG_HOME || `${homedir()}/.config`}/${MANIFEST_NAME}`);
  return paths;
}

async function readManifest(): Promise<Manifest | null> {
  for (const path of manifestCandidates()) {
    try {
      return JSON.parse(await fs.readFile(path, "utf8")) as Manifest;
    } catch { /* try next location */ }
  }
  return null;
}

/** Resolve the vault root: --vault > MORZ_VAULT > manifest (active, else only). */
async function discoverVault(): Promise<{ root: string; source: string }> {
  const eq = process.argv.find(arg => arg.startsWith("--vault="));
  const flag = eq ? eq.slice(8) : process.argv[process.argv.indexOf("--vault") + 1];
  if (flag) return { root: flag, source: "argument" };
  if (process.env.MORZ_VAULT) return { root: process.env.MORZ_VAULT, source: "environment" };
  const manifest = await readManifest();
  const vaults = (manifest?.vaults ?? []).filter(entry => entry?.root);
  if (vaults.length) {
    const active = vaults.find(entry => entry.id === manifest?.activeVault) ?? vaults[0];
    return { root: active.root, source: "manifest" };
  }
  throw new Error(
    "No vault found. Pass --vault <folder> (or set MORZ_VAULT), or open a folder once in the " +
    "Morz desktop app so it writes its vault manifest.");
}

const vaultRoot = (await discoverVault()).root;
try {
  const stat = await fs.stat(vaultRoot);
  if (!stat.isDirectory()) throw new Error("not a directory");
} catch {
  console.error(`[morz-mcp] vault root is not accessible: ${vaultRoot}`);
  process.exit(1);
}

const vault = new Vault(vaultRoot);
const scan = new VaultScan();
const startedViaFlag = Boolean(process.argv.find(arg => arg.startsWith("--vault")));

const server = new McpServer({ name: "morz-mcp", version: "0.1.0" });

/** Uniform error mapping: any throw becomes a VaultError the SDK reports as isError. */
function rethrow(error: unknown): never {
  if (error instanceof VaultError || error instanceof PathError) throw error;
  throw new VaultError("internal", error instanceof Error ? error.message : String(error));
}

const notePath = z.string().describe("Vault-relative note path, e.g. notes/idea.md");
const expectedMtime = z.number().optional().describe(
  "mtime (ms) from a previous read/write of this note. When given and the file has changed since, " +
  "the write is refused and the current mtime returned — re-read and merge instead of clobbering.");

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

// ---------------------------------------------------------------- vault tools

server.tool("list_vaults", "List known Morz vaults and which one this server serves.", {}, { readOnlyHint: true },
  async () => {
    if (startedViaFlag) return json({ active: vaultRoot, vaults: [{ root: vaultRoot, source: "argument" }] });
    const manifest = await readManifest();
    return json({ active: vaultRoot, activeId: manifest?.activeVault ?? null, vaults: (manifest?.vaults ?? []).filter(entry => entry?.root) });
  });

server.tool("list_notes", "List markdown notes in the vault (recursive, hidden/system folders excluded).",
  {
    folder: z.string().optional().describe("Optional subfolder to list"),
    limit: z.number().int().min(1).max(1000).optional().describe("Max notes returned (default 200, hard cap 1000)"),
  }, { readOnlyHint: true },
  async ({ folder, limit }) => {
    const notes = await vault.listNotes(folder ?? "", Math.min(limit ?? 200, 1000));
    return json({ vault: vaultRoot, count: notes.length, notes });
  });

server.tool("read_note", "Read a note. Returns mtime — pass it back as expectedMtime when you later write this note.",
  { path: notePath }, { readOnlyHint: true },
  async ({ path }) => {
    try { return json(await vault.readNote(path)); } catch (error) { rethrow(error); }
  });

server.tool("write_note", "Create or overwrite a note (parent folders created). Pass expectedMtime from your last read to avoid clobbering a concurrent edit.",
  { path: notePath, text: z.string().describe("Full new note content (markdown)"), expectedMtime },
  { destructiveHint: true },
  async ({ path, text, expectedMtime: expected }) => {
    try { return json(await vault.writeNote(path, text, expected)); } catch (error) { rethrow(error); }
  });

server.tool("append_to_note", "Append text to the end of a note (created when missing).",
  { path: notePath, text: z.string().describe("Text to append"), expectedMtime },
  async ({ path, text, expectedMtime: expected }) => {
    try { return json(await vault.appendNote(path, text, expected)); } catch (error) { rethrow(error); }
  });

server.tool("delete_note", "Soft-delete a note into the vault's .trash (the Morz trash UI can restore it). Never hard-deletes.",
  { path: notePath }, { destructiveHint: true },
  async ({ path }) => {
    try {
      const item = await moveToTrash(vaultRoot, path);
      if (!item) throw new VaultError("not_found", `Note not found: ${path}`);
      return json({ deleted: path, trashId: item.id, restorable: true });
    } catch (error) { rethrow(error); }
  });

// ---------------------------------------------------------------- discovery tools

server.tool("search_notes", "Substring search across the vault. Scores by matched terms with a title bonus; returns up to 3 matching lines per note.",
  {
    query: z.string().min(1).describe("Space-separated terms (any match counts)"),
    limit: z.number().int().min(1).max(100).optional().describe("Max notes returned (default 20)"),
  }, { readOnlyHint: true },
  async ({ query, limit }) => {
    await scan.refresh(vault);
    return json({ query, hits: scan.search(query, limit ?? 20) });
  });

server.tool("get_tags", "All tags in the vault with usage counts and up to 20 notes per tag.",
  {}, { readOnlyHint: true },
  async () => {
    await scan.refresh(vault);
    const tags = [...scan.tagMap().entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([tag, notes]) => ({ tag, count: notes.length, notes: notes.slice(0, 20) }));
    return json({ tags });
  });

server.tool("get_backlinks", "Notes whose links resolve to the given note (with the line each link appears on).",
  { path: notePath }, { readOnlyHint: true },
  async ({ path }) => {
    await scan.refresh(vault);
    const target = scan.resolveLink(path) ?? path;
    return json({ path: target, backlinks: scan.backlinks(target) });
  });

server.tool("get_outgoing_links", "Links inside the given note ([[wikilinks]], ![[embeds]] and internal md links).",
  { path: notePath }, { readOnlyHint: true },
  async ({ path }) => {
    await scan.refresh(vault);
    return json({ path, links: scan.outgoing(path) });
  });

server.tool("get_vault_stats", "Vault overview: note count, size, word count, top tags and recently modified notes.",
  {}, { readOnlyHint: true },
  async () => {
    await scan.refresh(vault);
    return json({ vault: vaultRoot, ...scan.stats() });
  });

server.tool("get_note_info", "One note's metadata: title, mtime, size, tags, outgoing/backlink counts.",
  { path: notePath }, { readOnlyHint: true },
  async ({ path }) => {
    try {
      await scan.refresh(vault);
      const rel = scan.resolveLink(path) ?? path;
      const file = await vault.statNote(rel);
      const text = await vault.readText(rel).catch(() => "");
      return json({
        path: rel,
        title: noteTitle(text, rel),
        mtime: file.mtime,
        size: file.size,
        tags: scan.tagsOf(rel),
        outgoing: scan.outgoing(rel).length,
        backlinks: scan.backlinks(rel).length,
      });
    } catch (error) { rethrow(error); }
  });

// ---------------------------------------------------------------- resources

server.registerResource(
  "note",
  new ResourceTemplate("note:///{+path}", {
    list: async () => {
      await scan.refresh(vault, 0);
      const notes = await vault.listNotes("", 200);
      return {
        resources: notes.map(note => ({
          uri: `note:///${note.path}`,
          name: basename(note.path),
          mimeType: "text/markdown",
        })),
      };
    },
  }),
  { mimeType: "text/markdown", description: "A markdown note in the Morz vault" },
  async (uri, variables) => {
    const rel = decodeURIComponent(String(variables.path));
    const text = await vault.readText(rel);
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
  },
);

// ---------------------------------------------------------------- start

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[morz-mcp] serving vault ${vaultRoot}`);
