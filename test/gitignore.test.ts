import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { spawnSync } from "node:child_process"
import { gitIgnoredPaths } from "../src/gitignore.ts"

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "occ-gitignore-"))
  spawnSync("git", ["init", "-q"], { cwd: dir })
  writeFileSync(join(dir, ".gitignore"), "local-only.yml\n.idea/\n")
  writeFileSync(join(dir, "local-only.yml"), "x")
  mkdirSync(join(dir, ".idea"))
  writeFileSync(join(dir, ".idea", "workspace.xml"), "x")
  writeFileSync(join(dir, "tracked.ts"), "x")
  return dir
}

function withRepo(fn: (dir: string) => void): void {
  const dir = makeRepo()
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("gitIgnoredPaths", () => {
  test("detects an ignored file path", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, ["local-only.yml"])).toEqual(["local-only.yml"])
    })
  })

  test("detects a path under an ignored directory", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, [".idea/workspace.xml"])).toEqual([".idea/workspace.xml"])
    })
  })

  test("returns [] for a tracked/clean path", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, ["tracked.ts"])).toEqual([])
    })
  })

  test("intersects the result back against the input set", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, ["tracked.ts", "local-only.yml"])).toEqual(["local-only.yml"])
    })
  })

  test("returns [] for a non-git directory (fail-open)", () => {
    const dir = mkdtempSync(join(tmpdir(), "occ-notgit-"))
    try {
      expect(gitIgnoredPaths(dir, ["local-only.yml"])).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("returns [] for nonexistent paths", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, ["does/not/exist.txt"])).toEqual([])
    })
  })

  test("returns [] for an empty path list", () => {
    withRepo((dir) => {
      expect(gitIgnoredPaths(dir, [])).toEqual([])
    })
  })

  test("fails open when the directory does not exist", () => {
    expect(gitIgnoredPaths("/nonexistent/occ-gitignore/xyz", ["local-only.yml"])).toEqual([])
  })
})
