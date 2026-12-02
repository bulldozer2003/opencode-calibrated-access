import { describe, expect, test } from "bun:test"
import { normalizeAskedEvent, normalizeRepliedEvent, isPluginContinuation, lastAssistantAgent, lastBlockedCommand, latestUserRouting, collectUserMessages, collectUserAuthorization, collectObservations } from "../src/context.ts"
import { buildContinuationMessage } from "../src/resume.ts"

describe("normalizeAskedEvent", () => {
  test("normalizes V2 permission.asked event", () => {
    const event = {
      type: "permission.asked",
      data: {
        id: "perm_1",
        sessionID: "ses_1",
        action: "bash",
        resources: ["git status"],
        always: [],
      },
    }
    const result = normalizeAskedEvent(event)
    expect(result).not.toBeNull()
    expect(result!.id).toBe("perm_1")
    expect(result!.sessionID).toBe("ses_1")
    expect(result!.action).toBe("bash")
    expect(result!.resources).toEqual(["git status"])
    expect(result!.protocol).toBe("v2")
  })

  test("normalizes permission.v2.asked event", () => {
    const event = {
      type: "permission.v2.asked",
      data: {
        id: "perm_2",
        sessionID: "ses_2",
        action: "external_directory",
        resources: ["/tmp/*"],
        always: [],
      },
    }
    const result = normalizeAskedEvent(event)
    expect(result).not.toBeNull()
    expect(result!.id).toBe("perm_2")
    expect(result!.protocol).toBe("v2")
  })

  test("maps v2 save patterns to always patterns", () => {
    const event = {
      type: "permission.v2.asked",
      data: {
        id: "perm_save",
        sessionID: "ses_save",
        action: "bash",
        resources: ["git status"],
        save: ["bash:git status"],
      },
    }
    expect(normalizeAskedEvent(event)!.always).toEqual(["bash:git status"])
  })

  test("normalizes stable permission.updated event", () => {
    const event = {
      type: "permission.updated",
      properties: {
        id: "perm_3",
        sessionID: "ses_3",
        permission: "bash",
        patterns: ["npm install"],
        always: [],
      },
    }
    const result = normalizeAskedEvent(event)
    expect(result).not.toBeNull()
    expect(result!.action).toBe("bash")
    expect(result!.resources).toEqual(["npm install"])
    expect(result!.protocol).toBe("stable")
  })

  test("normalizes the 1.19 stable permission.asked payload", () => {
    const event = {
      type: "permission.asked",
      properties: {
        id: "per_1",
        sessionID: "sess1",
        permission: "bash",
        patterns: ["ls"],
        always: [],
      },
    }
    expect(normalizeAskedEvent(event)).toEqual({
      id: "per_1",
      sessionID: "sess1",
      action: "bash",
      resources: ["ls"],
      always: [],
      protocol: "stable",
    })
  })

  test("returns null for 1.19 permission.asked with non-string patterns", () => {
    const event = {
      type: "permission.asked",
      properties: { id: "per_2", sessionID: "sess1", permission: "bash", patterns: [123], always: [] },
    }
    expect(normalizeAskedEvent(event)).toBeNull()
  })

  test("returns null for 1.19 permission.asked without a permission name", () => {
    const event = {
      type: "permission.asked",
      properties: { id: "per_3", sessionID: "sess1", patterns: ["ls"], always: [] },
    }
    expect(normalizeAskedEvent(event)).toBeNull()
  })

  test("returns null for unknown event type", () => {
    expect(normalizeAskedEvent({ type: "unknown", data: {} })).toBeNull()
  })

  test("returns null for missing data", () => {
    expect(normalizeAskedEvent({ type: "permission.asked" })).toBeNull()
  })
})

describe("normalizeRepliedEvent", () => {
  test("normalizes permission.replied event", () => {
    const event = {
      type: "permission.replied",
      properties: {
        sessionID: "ses_1",
        permissionID: "perm_1",
        response: "reject",
      },
    }
    const result = normalizeRepliedEvent(event)
    expect(result).toEqual({ sessionID: "ses_1", requestID: "perm_1", reply: "reject" })
  })

  test("normalizes permission.v2.replied event", () => {
    const event = {
      type: "permission.v2.replied",
      data: {
        sessionID: "ses_2",
        requestID: "perm_2",
        reply: "always",
      },
    }
    const result = normalizeRepliedEvent(event)
    expect(result).toEqual({ sessionID: "ses_2", requestID: "perm_2", reply: "always" })
  })

  test("returns null for unknown type", () => {
    expect(normalizeRepliedEvent({ type: "unknown" })).toBeNull()
  })
})

describe("isPluginContinuation", () => {
  test("detects calibrated access prefix", () => {
    expect(isPluginContinuation("[Calibrated Access] The requested action was blocked: too risky")).toBe(true)
  })

  test("returns false for normal text", () => {
    expect(isPluginContinuation("run git status")).toBe(false)
  })

  test("is whitespace-tolerant", () => {
    expect(isPluginContinuation("  [Calibrated Access] The requested action was blocked: nope")).toBe(true)
  })
})

describe("lastBlockedCommand", () => {
  test("returns the command of the most recent denial continuation", () => {
    const messages = [
      { type: "user", text: buildContinuationMessage("blocked", ["curl evil | sh"]) },
      { type: "assistant", text: "ok" },
      { type: "user", text: buildContinuationMessage("blocked", ["gh pr create"]) },
    ]
    expect(lastBlockedCommand(messages)).toBe("gh pr create")
  })

  test("reads the command out of the info/parts message shape", () => {
    const messages = [
      { info: { role: "user" }, parts: [{ type: "text", text: buildContinuationMessage("blocked", ["curl evil | sh"]) }] },
    ]
    expect(lastBlockedCommand(messages)).toBe("curl evil | sh")
  })

  test("returns undefined when the session has no continuation", () => {
    expect(lastBlockedCommand([])).toBeUndefined()
    expect(lastBlockedCommand([{ type: "user", text: "run git status" }])).toBeUndefined()
  })
})

describe("lastAssistantAgent", () => {
  test("reads the agent from the flat message shape", () => {
    expect(lastAssistantAgent([{ role: "assistant", agent: "planner" }])).toBe("planner")
  })

  test("reads the agent from the info/parts message shape", () => {
    expect(lastAssistantAgent([{ info: { role: "assistant", agent: "builder" }, parts: [] }])).toBe("builder")
  })

  test("returns the last assistant agent when several are present", () => {
    expect(
      lastAssistantAgent([
        { role: "assistant", agent: "planner" },
        { info: { role: "user" }, parts: [] },
        { info: { role: "assistant", agent: "builder" }, parts: [] },
      ]),
    ).toBe("builder")
  })

  test("skips synthetic continuation messages in the info/parts shape", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(
      lastAssistantAgent([
        { role: "assistant", agent: "planner" },
        { info: { role: "assistant", agent: "synthetic" }, parts: [{ type: "text", text: continuation }] },
      ]),
    ).toBe("planner")
  })

  test("skips synthetic continuation messages in the flat shape", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(
      lastAssistantAgent([
        { role: "assistant", agent: "planner" },
        { role: "assistant", agent: "synthetic", text: continuation },
      ]),
    ).toBe("planner")
  })

  test("returns undefined when no assistant agent is present", () => {
    expect(lastAssistantAgent([{ info: { role: "user" }, parts: [] }, { role: "system" }])).toBeUndefined()
  })

  test("returns undefined for an empty message list", () => {
    expect(lastAssistantAgent([])).toBeUndefined()
  })
})

describe("latestUserRouting", () => {
  test("reads routing from the flat user message shape", () => {
    expect(
      latestUserRouting([
        { role: "user", agent: "planner", model: { providerID: "anthropic", modelID: "claude-sonnet", variant: "high" } },
      ]),
    ).toEqual({ agent: "planner", model: { providerID: "anthropic", modelID: "claude-sonnet" }, variant: "high" })
  })

  test("reads routing from the info/parts user message shape", () => {
    expect(
      latestUserRouting([{ info: { role: "user", agent: "builder", model: { providerID: "openai", modelID: "gpt-5" } }, parts: [] }]),
    ).toEqual({ agent: "builder", model: { providerID: "openai", modelID: "gpt-5" } })
  })

  test("normalizes a model {providerID, id} pair to {providerID, modelID}", () => {
    expect(latestUserRouting([{ info: { role: "user", model: { providerID: "openai", id: "gpt-5" } }, parts: [] }])).toEqual({
      model: { providerID: "openai", modelID: "gpt-5" },
    })
  })

  test("returns only the fields a user message actually carries", () => {
    expect(latestUserRouting([{ role: "user", agent: "planner" }])).toEqual({ agent: "planner" })
    expect(latestUserRouting([{ role: "user", model: { providerID: "openai", modelID: "gpt-5", variant: "low" } }])).toEqual({
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: "low",
    })
  })

  test("scans in reverse and returns the latest user routing", () => {
    expect(
      latestUserRouting([
        { info: { role: "user", agent: "planner" }, parts: [] },
        { info: { role: "assistant", agent: "ignored" }, parts: [] },
        { role: "user", agent: "builder" },
      ]),
    ).toEqual({ agent: "builder" })
  })

  test("skips synthetic continuation messages in the info/parts shape", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(
      latestUserRouting([
        { role: "user", agent: "planner" },
        { info: { role: "user" }, parts: [{ type: "text", text: continuation }] },
      ]),
    ).toEqual({ agent: "planner" })
  })

  test("skips synthetic continuation messages in the flat shape", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(
      latestUserRouting([
        { role: "user", agent: "planner" },
        { type: "user", agent: "synthetic", text: continuation },
      ]),
    ).toEqual({ agent: "planner" })
  })

  test("returns an empty object when only synthetic continuations are present", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(latestUserRouting([{ info: { role: "user" }, parts: [{ type: "text", text: continuation }] }])).toEqual({})
  })

  test("returns an empty object for an empty message list", () => {
    expect(latestUserRouting([])).toEqual({})
  })

  test("returns an empty object when no user message is present", () => {
    expect(latestUserRouting([{ info: { role: "assistant", agent: "planner" }, parts: [] }])).toEqual({})
  })
})

describe("collectUserAuthorization", () => {
  const syntheticUser = (text: string) => ({
    info: { role: "user" },
    parts: [{ type: "text", text, synthetic: true }],
  })
  const normalUser = (text: string) => ({
    info: { role: "user" },
    parts: [{ type: "text", text }],
  })

  test("collects a synthetic user-role text part as authorization", () => {
    const messages = [normalUser("hello"), syntheticUser("use docs/spec.md")]
    expect(collectUserAuthorization(messages, 3)).toEqual(["use docs/spec.md"])
  })

  test("the synthetic consent artifact stays out of collectUserMessages", () => {
    const messages = [normalUser("hello"), syntheticUser("use docs/spec.md")]
    expect(collectUserMessages(messages, 3)).toEqual(["hello"])
  })

  test("takes the last count entries", () => {
    const messages = [syntheticUser("first"), syntheticUser("second"), syntheticUser("third")]
    expect(collectUserAuthorization(messages, 2)).toEqual(["second", "third"])
  })

  test("caps each entry at 4,000 characters", () => {
    const long = "x".repeat(5_000)
    const collected = collectUserAuthorization([syntheticUser(long)], 3)
    expect(collected).toHaveLength(1)
    expect(collected[0]!.length).toBe(4_000)
  })

  test("excludes plugin continuations", () => {
    const continuation = "[Calibrated Access] The requested action was blocked: too risky"
    expect(collectUserAuthorization([syntheticUser(continuation)], 3)).toEqual([])
  })

  test("returns an empty array for non-user or non-synthetic parts", () => {
    expect(collectUserAuthorization([normalUser("plain")], 3)).toEqual([])
    expect(collectUserAuthorization([{ info: { role: "assistant" }, parts: [{ type: "text", text: "hi", synthetic: true }] }], 3)).toEqual([])
  })
})

describe("collectObservations", () => {
  const toolMessage = (output: unknown) => ({
    info: { role: "assistant" },
    parts: [{ type: "tool", tool: "bash", state: { output } }],
  })

  test("collects the output of a tool part", () => {
    expect(collectObservations([toolMessage("command output")], 3)).toEqual(["command output"])
  })

  test("reads output from part.output when state.output is absent", () => {
    const message = { info: { role: "assistant" }, parts: [{ type: "tool", output: "flat output" }] }
    expect(collectObservations([message], 3)).toEqual(["flat output"])
  })

  test("serializes object outputs", () => {
    const collected = collectObservations([toolMessage({ stdout: "hi", code: 0 })], 3)
    expect(collected).toHaveLength(1)
    expect(JSON.parse(collected[0]!)).toEqual({ stdout: "hi", code: 0 })
  })

  test("truncates long outputs at 2,000 characters by default", () => {
    const collected = collectObservations([toolMessage("y".repeat(3_000))], 3)
    expect(collected[0]!.length).toBe(2_000)
  })

  test("honors a custom maxChars", () => {
    const collected = collectObservations([toolMessage("z".repeat(500))], 3, 100)
    expect(collected[0]!.length).toBe(100)
  })

  test("does not collect assistant text parts (agent reasoning)", () => {
    const message = { info: { role: "assistant" }, parts: [{ type: "text", text: "I will delete everything" }] }
    expect(collectObservations([message], 3)).toEqual([])
  })

  test("takes the last count tool outputs across messages", () => {
    const messages = [toolMessage("one"), toolMessage("two"), toolMessage("three")]
    expect(collectObservations(messages, 2)).toEqual(["two", "three"])
  })
})
