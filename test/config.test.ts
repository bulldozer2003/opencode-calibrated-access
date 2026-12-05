import { describe, expect, test } from "bun:test"
import { parseConfig } from "../src/config.ts"

describe("parseConfig", () => {
  test("uses defaults when no options provided", () => {
    const saved = process.env.TYPESAFE_API_KEY
    delete process.env.TYPESAFE_API_KEY
    const config = parseConfig({})
    expect(config.mode).toBe("enforce")
    expect(config.signalThresholds.destructive).toEqual({ block: 0.85, ask: 0.6 })
    expect(config.signalThresholds.secret_exposure).toEqual({ block: 0.7, ask: 0.5 })
    expect(config.provider).toBe("typesafe")
    expect(config.systemOneBaseUrl).toBe("https://api.typesafe.ai/v1")
    expect(config.systemOneModel).toBe("jev-latest")
    expect(config.systemOneApiKey).toBeUndefined()
    expect(config.sessionApprovals).toBe(true)
    expect(config.contextMessageCount).toBe(3)
    expect(config.diagnosticsPath).toBeUndefined()
    process.env.TYPESAFE_API_KEY = saved
  })

  test("accepts shadow mode", () => {
    expect(parseConfig({ mode: "shadow" }).mode).toBe("shadow")
    expect(parseConfig({ mode: "enforce" }).mode).toBe("enforce")
  })

  test("rejects invalid mode", () => {
    expect(() => parseConfig({ mode: "monitor" })).toThrow(/mode/)
  })

  test("merges custom signal thresholds over defaults", () => {
    const config = parseConfig({ signalThresholds: { destructive: { block: 0.95 } } })
    expect(config.signalThresholds.destructive).toEqual({ block: 0.95, ask: 0.6 })
    expect(config.signalThresholds.severity).toEqual({ block: 0.85, ask: 0.6 })
  })

  test("rejects unknown signal threshold keys", () => {
    expect(() => parseConfig({ signalThresholds: { destructivo: { block: 0.5 } } })).toThrow(
      /signalThresholds\.destructivo is not a known signal/,
    )
  })

  test("rejects user_requested in signal thresholds", () => {
    expect(() => parseConfig({ signalThresholds: { user_requested: { block: 0.5 } } })).toThrow(
      /not a known signal/,
    )
  })

  test("accepts and defaults user_prohibited thresholds", () => {
    expect(parseConfig({}).signalThresholds.user_prohibited).toEqual({ block: 0.7, ask: 0.5 })
    const overridden = parseConfig({ signalThresholds: { user_prohibited: { block: 0.9 } } })
    expect(overridden.signalThresholds.user_prohibited).toEqual({ block: 0.9, ask: 0.5 })
  })

  test("rejects signal thresholds where ask exceeds block", () => {
    expect(() => parseConfig({ signalThresholds: { destructive: { block: 0.5, ask: 0.7 } } })).toThrow(/destructive/)
  })

  test("rejects out-of-range signal thresholds", () => {
    expect(() => parseConfig({ signalThresholds: { destructive: { block: 1.5 } } })).toThrow(/destructive/)
    expect(() => parseConfig({ signalThresholds: { destructive: { ask: -0.1 } } })).toThrow(/destructive/)
  })

  test("signal thresholds merge ask only", () => {
    const config = parseConfig({ signalThresholds: { severity: { ask: 0.4 } } })
    expect(config.signalThresholds.severity).toEqual({ block: 0.85, ask: 0.4 })
  })

  test("accepts custom System One model via systemOneModel", () => {
    const config = parseConfig({ systemOneModel: "jev-1.14" })
    expect(config.systemOneModel).toBe("jev-1.14")
  })

  test("rejects empty System One model", () => {
    expect(() => parseConfig({ systemOneModel: "" })).toThrow(/systemOneModel/)
    expect(() => parseConfig({ systemOneModel: "   " })).toThrow(/systemOneModel/)
  })

  test("backward compat: typesafeModel maps to systemOneModel", () => {
    const config = parseConfig({ typesafeModel: "jev-1.13.0" })
    expect(config.systemOneModel).toBe("jev-1.13.0")
  })

  test("systemOneModel takes precedence over typesafeModel", () => {
    const config = parseConfig({ systemOneModel: "jev-1.14", typesafeModel: "jev-1.13.0" })
    expect(config.systemOneModel).toBe("jev-1.14")
  })

  test("blank systemOneModel falls back to typesafeModel alias", () => {
    const config = parseConfig({ systemOneModel: "", typesafeModel: "jev-1.13" })
    expect(config.systemOneModel).toBe("jev-1.13")
  })

  test("blank typesafeModel alias falls through to default rather than breaking backward compat", () => {
    const config = parseConfig({ typesafeModel: "   " })
    expect(config.systemOneModel).toBe("jev-latest")
  })

  test("blank typesafeApiKey alias falls through to env or undefined rather than shadowing", () => {
    const saved = process.env.TYPESAFE_API_KEY
    delete process.env.TYPESAFE_API_KEY
    expect(parseConfig({ typesafeApiKey: "   " }).systemOneApiKey).toBeUndefined()
    process.env.TYPESAFE_API_KEY = saved
  })

  test("backward compat: typesafeApiKey maps to systemOneApiKey", () => {
    const config = parseConfig({ typesafeApiKey: "sk-test" })
    expect(config.systemOneApiKey).toBe("sk-test")
  })

  test("systemOneApiKey takes precedence over typesafeApiKey", () => {
    const config = parseConfig({ systemOneApiKey: "sk-new", typesafeApiKey: "sk-old" })
    expect(config.systemOneApiKey).toBe("sk-new")
  })

  test("blank systemOneApiKey falls back to typesafeApiKey alias", () => {
    const config = parseConfig({ systemOneApiKey: "", typesafeApiKey: "sk-old" })
    expect(config.systemOneApiKey).toBe("sk-old")
  })

  test("reads System One API key from TYPESAFE_API_KEY env", () => {
    process.env.TYPESAFE_API_KEY = "env-key-test"
    const config = parseConfig({})
    expect(config.systemOneApiKey).toBe("env-key-test")
    delete process.env.TYPESAFE_API_KEY
  })

  test("custom systemOneBaseUrl", () => {
    const config = parseConfig({ systemOneBaseUrl: "https://openrouter.ai/api/v1" })
    expect(config.systemOneBaseUrl).toBe("https://openrouter.ai/api/v1")
  })

  test("disables session approvals", () => {
    expect(parseConfig({ sessionApprovals: false }).sessionApprovals).toBe(false)
    expect(parseConfig({}).sessionApprovals).toBe(true)
  })

  test("bounds context message count", () => {
    expect(parseConfig({ contextMessageCount: 5 }).contextMessageCount).toBe(5)
    expect(() => parseConfig({ contextMessageCount: 0 })).toThrow(/contextMessageCount/)
    expect(() => parseConfig({ contextMessageCount: 11 })).toThrow(/contextMessageCount/)
  })

  test("enables diagnostics with explicit path", () => {
    const config = parseConfig({ diagnosticsPath: "/tmp/decisions.jsonl" })
    expect(config.diagnosticsPath).toBe("/tmp/decisions.jsonl")
  })

  test("defaults to typesafe provider", () => {
    const config = parseConfig({})
    expect(config.provider).toBe("typesafe")
  })

  test("accepts openai-compatible provider", () => {
    const config = parseConfig({ provider: "openai-compatible" })
    expect(config.provider).toBe("openai-compatible")
  })

  test("rejects invalid provider", () => {
    expect(() => parseConfig({ provider: "anthropic" })).toThrow(/provider/)
  })

  test("parses openai config options", () => {
    const config = parseConfig({
      openaiBaseUrl: "https://my-proxy.example.com/v1",
      openaiModel: "gpt-4o",
      openaiApiKey: "sk-custom",
    })
    expect(config.openaiBaseUrl).toBe("https://my-proxy.example.com/v1")
    expect(config.openaiModel).toBe("gpt-4o")
    expect(config.openaiApiKey).toBe("sk-custom")
  })

  test("defaults openaiBaseUrl when not set", () => {
    const config = parseConfig({})
    expect(config.openaiBaseUrl).toBe("https://api.openai.com/v1")
  })

  test("defaults openaiModel to gpt-4o-mini", () => {
    const config = parseConfig({})
    expect(config.openaiModel).toBe("gpt-4o-mini")
  })

  test("reads openai api key from environment", () => {
    process.env.OPENAI_API_KEY = "env-openai-key"
    const config = parseConfig({ provider: "openai-compatible" })
    expect(config.openaiApiKey).toBe("env-openai-key")
    delete process.env.OPENAI_API_KEY
  })
})

describe("parseConfig askTier", () => {
  test("defaults to terminal", () => {
    expect(parseConfig({}).askTier).toBe("terminal")
  })

  test("accepts terminal and human", () => {
    expect(parseConfig({ askTier: "terminal" }).askTier).toBe("terminal")
    expect(parseConfig({ askTier: "human" }).askTier).toBe("human")
  })

  test("rejects an invalid askTier", () => {
    expect(() => parseConfig({ askTier: "gui" })).toThrow(/askTier/)
    expect(() => parseConfig({ askTier: "gui" })).toThrow(
      'Calibrated Access askTier must be "terminal" or "human"',
    )
  })
})

describe("parseConfig retry caps", () => {
  test("defaults to 3 consecutive and 20 per session", () => {
    const config = parseConfig({})
    expect(config.retryCapConsecutive).toBe(3)
    expect(config.retryCapSession).toBe(20)
  })

  test("defaults the retry-cap window to 60 minutes", () => {
    expect(parseConfig({}).retryCapWindowMinutes).toBe(60)
  })

  test("accepts positive integer overrides", () => {
    const config = parseConfig({ retryCapConsecutive: 5, retryCapSession: 50 })
    expect(config.retryCapConsecutive).toBe(5)
    expect(config.retryCapSession).toBe(50)
  })

  test("accepts a retry-cap window override", () => {
    expect(parseConfig({ retryCapWindowMinutes: 15 }).retryCapWindowMinutes).toBe(15)
  })

  test("rejects non-positive retry caps", () => {
    expect(() => parseConfig({ retryCapConsecutive: 0 })).toThrow(/retryCapConsecutive/)
    expect(() => parseConfig({ retryCapSession: -1 })).toThrow(/retryCapSession/)
  })

  test("rejects non-integer retry caps", () => {
    expect(() => parseConfig({ retryCapConsecutive: 2.5 })).toThrow(/retryCapConsecutive/)
    expect(() => parseConfig({ retryCapSession: "20" })).toThrow(/retryCapSession/)
  })

  test("rejects a non-positive, non-integer, or non-numeric retry-cap window", () => {
    expect(() => parseConfig({ retryCapWindowMinutes: 0 })).toThrow(/retryCapWindowMinutes/)
    expect(() => parseConfig({ retryCapWindowMinutes: -1 })).toThrow(/retryCapWindowMinutes/)
    expect(() => parseConfig({ retryCapWindowMinutes: 2.5 })).toThrow(/retryCapWindowMinutes/)
    expect(() => parseConfig({ retryCapWindowMinutes: "60" })).toThrow(/retryCapWindowMinutes/)
  })
})
