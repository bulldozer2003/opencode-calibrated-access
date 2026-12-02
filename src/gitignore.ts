import { spawnSync } from "node:child_process"

/**
 * Resolve which of `paths` git ignores, via `git check-ignore` (#38). This is
 * an additive caution channel: the caller feeds the result into
 * `fastFindings`, where a gitignored path becomes an ask-floor caution, never a
 * hard deny. The lookup is therefore fail-open — any error, timeout, non-git
 * directory or non-zero exit yields `[]` rather than throwing or blocking.
 *
 * The lookup runs only for file-tool (`read`/`edit`) requests; a subprocess on
 * every bash command would be unacceptable. The function is pure with respect
 * to the filesystem (it only reads git's ignore rules) and never throws.
 */
export function gitIgnoredPaths(directory: string | undefined, paths: string[]): string[] {
  if (paths.length === 0) return []
  try {
    const result = spawnSync("git", ["check-ignore", "--", ...paths], {
      cwd: directory ?? process.cwd(),
      encoding: "utf8",
      timeout: 3_000,
    })
    if (result.status !== 0) return []
    const stdout = typeof result.stdout === "string" ? result.stdout : ""
    const ignored = new Set(
      stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    )
    return paths.filter((path) => ignored.has(path))
  } catch {
    return []
  }
}
