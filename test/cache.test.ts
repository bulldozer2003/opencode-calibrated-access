import { describe, expect, test } from "bun:test"
import { SessionApprovalCache } from "../src/cache.ts"

describe("SessionApprovalCache", () => {
  test("starts empty", () => {
    const cache = new SessionApprovalCache()
    expect(cache.has("ses_root", "bash", ["git status"])).toBe(false)
  })

  test("adds and retrieves", () => {
    const cache = new SessionApprovalCache()
    cache.add("ses_root", "bash", ["git status"])
    expect(cache.has("ses_root", "bash", ["git status"])).toBe(true)
  })

  test("different session does not match", () => {
    const cache = new SessionApprovalCache()
    cache.add("ses_root", "bash", ["git status"])
    expect(cache.has("ses_other", "bash", ["git status"])).toBe(false)
  })

  test("different action does not match", () => {
    const cache = new SessionApprovalCache()
    cache.add("ses_root", "bash", ["git status"])
    expect(cache.has("ses_root", "external_directory", ["git status"])).toBe(false)
  })

  test("different patterns do not match", () => {
    const cache = new SessionApprovalCache()
    cache.add("ses_root", "bash", ["git status"])
    expect(cache.has("ses_root", "bash", ["git diff"])).toBe(false)
  })

  test("order of patterns does not matter", () => {
    const cache = new SessionApprovalCache()
    cache.add("ses_root", "bash", ["git status", "git diff"])
    expect(cache.has("ses_root", "bash", ["git diff", "git status"])).toBe(true)
  })
})

describe("SessionApprovalCache appeals", () => {
  test("starts empty", () => {
    const cache = new SessionApprovalCache()
    expect(cache.hasAppeal("ses_root", "bash", [], "gh pr create")).toBe(false)
  })

  test("marks and retrieves the appeal for the exact command", () => {
    const cache = new SessionApprovalCache()
    cache.markAppeal("ses_root", "bash", [], "gh pr create")
    expect(cache.hasAppeal("ses_root", "bash", [], "gh pr create")).toBe(true)
  })

  test("a different command with the same session/action/patterns does not match", () => {
    const cache = new SessionApprovalCache()
    cache.markAppeal("ses_root", "bash", ["git status"], "gh pr create")
    expect(cache.hasAppeal("ses_root", "bash", ["git status"], "gh pr merge")).toBe(false)
  })

  test("different session, action, or patterns do not match", () => {
    const cache = new SessionApprovalCache()
    cache.markAppeal("ses_root", "bash", ["git status"], "gh pr create")
    expect(cache.hasAppeal("ses_other", "bash", ["git status"], "gh pr create")).toBe(false)
    expect(cache.hasAppeal("ses_root", "external_directory", ["git status"], "gh pr create")).toBe(false)
    expect(cache.hasAppeal("ses_root", "bash", ["git diff"], "gh pr create")).toBe(false)
  })
})
describe("SessionApprovalCache denial counters", () => {
  test("starts at zero", () => {
    const cache = new SessionApprovalCache()
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 0, total: 0 })
  })

  test("records consecutive and total denials", () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("ses_root")
    cache.recordDenial("ses_root")
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 2, total: 2 })
  })

  test("denials age out of the sliding window for both consecutive and total", () => {
    const cache = new SessionApprovalCache()
    const base = 1_700_000_000_000
    cache.recordDenial("ses_root", base - 121 * 60_000)
    cache.recordDenial("ses_root", base - 120 * 60_000)
    cache.recordDenial("ses_root", base - 30 * 60_000)
    expect(cache.denialCounts("ses_root", 60 * 60_000, base)).toEqual({ consecutive: 1, total: 1 })
  })

  test("a wider window keeps older denials that a narrower one drops", () => {
    const cache = new SessionApprovalCache()
    const base = 1_700_000_000_000
    cache.recordDenial("ses_root", base - 90 * 60_000)
    expect(cache.denialCounts("ses_root", 120 * 60_000, base)).toEqual({ consecutive: 1, total: 1 })
    expect(cache.denialCounts("ses_root", 60 * 60_000, base)).toEqual({ consecutive: 0, total: 0 })
  })

  test("an allow resets consecutive but keeps total", () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("ses_root")
    cache.recordDenial("ses_root")
    cache.recordAllow("ses_root")
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 0, total: 2 })
    cache.recordDenial("ses_root")
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 1, total: 3 })
  })

  test("a TUI approval (cache.add) resets the whole breaker", () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("ses_root")
    cache.add("ses_root", "bash", ["git status"])
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 0, total: 0 })
  })

  test("counters are per session", () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("ses_root")
    expect(cache.denialCounts("ses_other")).toEqual({ consecutive: 0, total: 0 })
  })

  test("clear resets counters", () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("ses_root")
    cache.clear()
    expect(cache.denialCounts("ses_root")).toEqual({ consecutive: 0, total: 0 })
  })
})
