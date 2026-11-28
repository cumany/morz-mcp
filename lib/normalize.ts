// POSIX-style path helpers for vault-relative paths — a verbatim port of the
// relevant subset of src/storage/paths.ts, so the editor and this server fold
// paths identically ("a/./b", "a\\b" → "a/b", empty segments dropped).
export function normalize(path: string) {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return out.join("/");
}
export const join = (...parts: string[]) => normalize(parts.filter(Boolean).join("/"));
export const dirname = (path: string) => { const n = normalize(path); const i = n.lastIndexOf("/"); return i < 0 ? "" : n.slice(0, i); };
export const basename = (path: string) => { const n = normalize(path); return n.slice(n.lastIndexOf("/") + 1); };
