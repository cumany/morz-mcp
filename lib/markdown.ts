// Markdown extraction for the scan layer — a port of the semantics of
// src/core/mask.ts + src/core/metadata.ts (extractLinks / extractTags), kept
// self-contained so the MCP server shares the editor's notion of what counts
// as a link or a tag: fenced code, inline code, frontmatter and HTML comments
// are never scanned; `[[note#head]]` anchors and `#fff`-style hex colors are
// not links/tags.
import { basename } from "./normalize.ts";

// ---------------------------------------------------------------- mask

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Mask "not body text" spans into same-length spaces (port of core/mask.ts). */
export function maskNonText(source: string): string {
  const mask = new Uint8Array(source.length);
  const mark = (from: number, to: number) => {
    for (let i = Math.max(0, from); i < Math.min(mask.length, to); i++) mask[i] = 1;
  };

  let offset = 0;
  let fence: { char: string; size: number } | null = null;
  let inFrontMatter = false;
  let inComment = false;

  for (const rawLine of source.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const lineStart = offset;
    const lineEnd = offset + rawLine.length;
    offset = lineEnd + 1;

    if (lineStart === 0 && /^---[ \t]*$/.test(line)) { inFrontMatter = true; mark(lineStart, lineEnd); continue; }
    if (inFrontMatter) {
      mark(lineStart, lineEnd);
      if (/^(---|\.\.\.)[ \t]*$/.test(line)) inFrontMatter = false;
      continue;
    }

    if (fence) {
      mark(lineStart, lineEnd);
      const close = new RegExp(`^ {0,3}${fence.char}{${fence.size},}[ \\t]*$`);
      if (close.test(line)) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) { fence = { char: open[1][0], size: open[1].length }; mark(lineStart, lineEnd); continue; }

    inComment = maskLine(line, lineStart, mask, inComment, mark);
  }

  let out = "";
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    out += mask[i] && code !== 10 && code !== 13 ? " " : source[i];
  }
  return out;
}

/** Inline pass: HTML comments, inline code, escapes. Returns comment continuation. */
function maskLine(line: string, base: number, mask: Uint8Array, startedInComment: boolean, mark: (a: number, b: number) => void): boolean {
  const masked = (i: number) => mask[base + i] === 1;
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);

    if (startedInComment || rest.startsWith("<!--")) {
      const from = startedInComment ? i : i + 4;
      const close = line.indexOf("-->", from);
      if (close < 0) { mark(base + i, base + line.length); return true; }
      mark(base + i, base + close + 3);
      startedInComment = false;
      i = close + 3;
      continue;
    }

    if (line[i] === "\\" && i + 1 < line.length && "[]()!`<".includes(line[i + 1])) {
      mark(base + i + 1, base + i + 2);
      i += 2;
      continue;
    }

    if (line[i] === "`" && !masked(i)) {
      let run = 0;
      while (line[i + run] === "`") run++;
      const fence = "`".repeat(run);
      const close = line.indexOf(fence, i + run);
      if (close !== -1) {
        mark(base + i, base + close + run);
        i = close + run;
        continue;
      }
      i += run;
      continue;
    }

    i++;
  }
  return startedInComment;
}

// ---------------------------------------------------------------- frontmatter

/** Minimal frontmatter reader: flat `key: value`, inline `[a, b]` arrays and dash lists. */
export function extractFrontmatter(source: string): Record<string, string | string[]> | null {
  if (!source.startsWith("---")) return null;
  const end = source.slice(3).match(/^(\n|\r\n)/);
  if (!end) return null;
  const rest = source.slice(3 + end[1].length);
  const close = rest.search(/^(---|\.\.\.)[ \t]*$/m);
  if (close < 0) return null;
  const block = rest.slice(0, close);

  const out: Record<string, string | string[]> = {};
  let current: string | null = null;
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const list = /^ {2}-\s*(.*)$/.exec(line);
    if (list && current) {
      const value = list[1].trim();
      if (value) {
        const existing = out[current];
        // `tags:` 先落了空串占位，首项要把占位换成数组。
        out[current] = Array.isArray(existing) ? [...existing, value] : existing === undefined || existing === "" ? [value] : existing;
      }
      continue;
    }
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!pair) continue;
    current = pair[1];
    const value = pair[2].trim();
    if (!value) { out[current] = ""; continue; }
    const inline = /^\[(.*)\]$/.exec(value);
    if (inline) {
      out[current] = inline[1].split(",").map(item => item.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } else {
      out[current] = value.replace(/^["']|["']$/g, "");
    }
  }
  return out;
}

/** Index just past the closing `---` of the frontmatter (or 0 when absent). */
export function frontmatterEnd(source: string): number {
  if (!source.startsWith("---")) return 0;
  const newline = source.slice(3).match(/^(\n|\r\n)/);
  if (!newline) return 0;
  const rest = source.slice(3 + newline[1].length);
  const close = rest.search(/^(---|\.\.\.)[ \t]*$/m);
  if (close < 0) return 0;
  const after = rest.slice(close).match(/^.*$/m);
  return 3 + newline[1].length + close + (after ? after[0].length : 0) + 1;
}

// ---------------------------------------------------------------- links

export interface ExtractedLink {
  /** Original link text inside the brackets, e.g. "note#head" or "a|alias". */
  link: string;
  /** Target path before any "#subpath", NFC-normalized and trimmed. */
  linkPath: string;
  /** "#..." suffix when present, empty otherwise. */
  subpath: string;
  /** Alias/display text when given. */
  displayText: string;
  /** Whether this was an embed (![[...]]). */
  isEmbed: boolean;
  /** 0-based line number. */
  line: number;
}

export function parseLinktext(linktext: string): { path: string; subpath: string } {
  const clean = linktext.normalize("NFC").trim();
  const hash = clean.indexOf("#");
  if (hash === -1) return { path: clean, subpath: "" };
  return { path: clean.slice(0, hash), subpath: clean.slice(hash) };
}

const WIKILINK_RE = /(!?)\[\[([^\[\]]+?)\]\]/g;
const MD_LINK = /\[([^\]\n]*)\]\(([^)\n]+)\)/g;

/** [[links]] + ![[embeds]] + internal md-links, semantics of core/metadata.ts extractLinks. */
export function extractLinks(source: string): ExtractedLink[] {
  const text = maskNonText(source);
  const links: ExtractedLink[] = [];
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const lineOf = (pos: number): number => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };

  WIKILINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = WIKILINK_RE.exec(text)) !== null && guard++ < 10000) {
    const body = m[2].trim();
    if (body.indexOf("[[") !== -1) continue;   // nested/unbalanced
    const pipe = body.indexOf("|");
    const href = pipe > 0 ? body.slice(0, pipe).trim() : body.trim();
    const title = pipe > 0 ? body.slice(pipe + 1).trim() : "";
    const { path, subpath } = parseLinktext(href);
    links.push({ link: href, linkPath: path, subpath, displayText: title, isEmbed: m[1] === "!", line: lineOf(m.index) });
  }

  MD_LINK.lastIndex = 0;
  while ((m = MD_LINK.exec(text)) !== null && guard++ < 20000) {
    const target = m[2].trim();
    if (/^(https?:|mailto:|data:|#|\/)/i.test(target)) continue;
    if (/\.(png|jpe?g|gif|svg|webp|pdf)$/i.test(target)) continue;
    const { path, subpath } = parseLinktext(decodeURI(target));
    links.push({ link: target, linkPath: path, subpath, displayText: m[1], isEmbed: false, line: lineOf(m.index) });
  }
  return links;
}

// ---------------------------------------------------------------- tags & headings

export interface ExtractedTag { tag: string; }

/**
 * Tags: frontmatter tags/tag + `#tag` in the body — semantics of
 * core/metadata.ts extractTags (numeric-only and heading-line tags excluded).
 */
export function extractTags(source: string): ExtractedTag[] {
  const found = new Map<string, string>();
  const add = (raw: string) => {
    const tag = raw.replace(/^#/, "").trim();
    if (!tag) return;
    // Obsidian rule: purely numeric (incl. / - _) is not a tag, #123 is a number
    if (/^[\p{N}/_-]+$/u.test(tag)) return;
    const key = tag.toLowerCase();
    if (!found.has(key)) found.set(key, tag);
  };

  const fm = extractFrontmatter(source);
  const fmTags = fm?.tags ?? fm?.tag;
  if (typeof fmTags === "string") fmTags.split(/[,\s]+/).forEach(add);
  else if (Array.isArray(fmTags)) fmTags.forEach(value => { if (typeof value === "string") add(value); });

  const body = source.slice(frontmatterEnd(source));
  let fenced = false, fenceMarker = "";
  for (const line of body.split("\n")) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (!fenced) { fenced = true; fenceMarker = fence[1][0]; }
      else if (fence[1][0] === fenceMarker) { fenced = false; }
      continue;
    }
    if (fenced) continue;
    if (/^\s{0,3}#{1,6}\s/.test(line)) continue;      // heading lines
    const cleaned = line
      .replace(/`[^`]*`/g, " ")
      .replace(/!?\[\[[^\]]*\]\]/g, " ")
      .replace(/\]\([^)]*\)/g, "]");
    const re = /(^|[\s(（<])#([\p{L}\p{N}_/-]+)/gu;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) add(m[2]);
  }
  return [...found.values()].map(tag => ({ tag }));
}

/** First ATX heading text ("# Hello" → "Hello"), skipping frontmatter and fences. */
export function firstHeading(source: string): string {
  const body = source.slice(frontmatterEnd(source));
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) return heading[1].trim();
  }
  return "";
}

/** Note title used by list/stats outputs: first heading, else file stem. */
export function noteTitle(source: string, relPath: string): string {
  return firstHeading(source) || basename(relPath).replace(/\.[^.]+$/, "");
}
