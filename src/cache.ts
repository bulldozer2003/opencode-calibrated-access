export interface DenialCounts {
  consecutive: number
  total: number
}

export class SessionApprovalCache {
  private store = new Set<string>()
  private appeals = new Set<string>()
  private denials = new Map<string, DenialCounts>()

  has(sessionID: string, action: string, patterns: string[]): boolean {
    return this.store.has(key(sessionID, action, patterns))
  }

  add(sessionID: string, action: string, patterns: string[]): void {
    this.store.add(key(sessionID, action, patterns))
    this.recordAllow(sessionID)
  }

  hasAppeal(sessionID: string, action: string, patterns: string[], command: string): boolean {
    return this.appeals.has(appealKey(sessionID, action, patterns, command))
  }

  markAppeal(sessionID: string, action: string, patterns: string[], command: string): void {
    this.appeals.add(appealKey(sessionID, action, patterns, command))
  }

  denialCounts(sessionID: string): DenialCounts {
    return this.denials.get(sessionID) ?? { consecutive: 0, total: 0 }
  }

  recordDenial(sessionID: string): DenialCounts {
    const current = this.denialCounts(sessionID)
    const next = { consecutive: current.consecutive + 1, total: current.total + 1 }
    this.denials.set(sessionID, next)
    return next
  }

  recordAllow(sessionID: string): void {
    const current = this.denials.get(sessionID)
    if (!current || current.consecutive === 0) return
    this.denials.set(sessionID, { consecutive: 0, total: current.total })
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
