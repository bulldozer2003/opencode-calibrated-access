export interface DenialCounts {
  consecutive: number
  total: number
}

interface DenialLog {
  at: number[]
  lastAllowAt: number | null
}

const DEFAULT_RETRY_CAP_WINDOW_MS = 60 * 60_000

export class SessionApprovalCache {
  private store = new Set<string>()
  private appeals = new Set<string>()
  private denials = new Map<string, DenialLog>()

  has(sessionID: string, action: string, patterns: string[]): boolean {
    return this.store.has(key(sessionID, action, patterns))
  }

  add(sessionID: string, action: string, patterns: string[]): void {
    this.store.add(key(sessionID, action, patterns))
    // A human TUI approval takes over the loop: reset the whole breaker, not
    // just the consecutive count (a plugin-path allow only resets consecutive).
    this.denials.delete(sessionID)
  }

  seed(sessionID: string, action: string, patterns: string[]): void {
    // Plugin-path seeding for the session-approval cache. Seeds the store only;
    // it mutates no counters — the recording branch's `recordAllow` is what
    // resets the consecutive count for a plugin-path allow.
    this.store.add(key(sessionID, action, patterns))
  }

  hasAppeal(sessionID: string, action: string, patterns: string[], command: string): boolean {
    return this.appeals.has(appealKey(sessionID, action, patterns, command))
  }

  markAppeal(sessionID: string, action: string, patterns: string[], command: string): void {
    this.appeals.add(appealKey(sessionID, action, patterns, command))
  }

  denialCounts(sessionID: string, windowMs = DEFAULT_RETRY_CAP_WINDOW_MS, now = Date.now()): DenialCounts {
    const log = this.denials.get(sessionID)
    if (!log) return { consecutive: 0, total: 0 }
    const cutoff = now - windowMs
    // Prune in place so a long-lived session cannot accumulate stale timestamps.
    log.at = log.at.filter((at) => at >= cutoff)
    const consecutive =
      log.lastAllowAt === null ? log.at.length : log.at.filter((at) => at > log.lastAllowAt!).length
    return { consecutive, total: log.at.length }
  }

  recordDenial(sessionID: string, now = Date.now()): DenialCounts {
    const log = this.denials.get(sessionID) ?? { at: [], lastAllowAt: null }
    const previous = Math.max(log.lastAllowAt ?? -Infinity, log.at[log.at.length - 1] ?? -Infinity)
    // Keep timestamps strictly increasing within a session so a denial in the
    // same millisecond as an allow is still counted as post-allow.
    const at = now > previous ? now : previous + 1
    log.at.push(at)
    this.denials.set(sessionID, log)
    return this.denialCounts(sessionID, DEFAULT_RETRY_CAP_WINDOW_MS, at)
  }

  recordAllow(sessionID: string, now = Date.now()): void {
    const log = this.denials.get(sessionID)
    if (!log) return
    // Resets consecutive only; pre-allow denials keep counting toward total
    // until they age out of the window. The allow marker never trails a
    // bumped denial timestamp, so `at > lastAllowAt` stays well-defined.
    log.lastAllowAt = Math.max(now, log.at[log.at.length - 1] ?? -Infinity)
  }

  clear(): void {
    this.store.clear()
    this.appeals.clear()
    this.denials.clear()
  }
}

function key(sessionID: string, action: string, patterns: string[]): string {
  const sorted = [...patterns].sort()
  return `${sessionID}::${action}::${JSON.stringify(sorted)}`
}

function appealKey(sessionID: string, action: string, patterns: string[], command: string): string {
  return `${key(sessionID, action, patterns)}::${command}`
}
