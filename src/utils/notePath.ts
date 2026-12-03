import { posix } from "path";

/** Normalizes a vault-relative note path, adding .md if needed, and refuses anything outside the vault or hidden. */
export function notePath(input: string): string {
  let path = posix.normalize(input.trim().replace(/\\/g, "/")).replace(/^\/+/, "");
  if (!path.toLowerCase().endsWith(".md")) path += ".md";
  if (path.split("/").some((s) => s === ".." || s.startsWith(".")))
    throw new Error(`Invalid note path: ${input}`);
  return path;
}
