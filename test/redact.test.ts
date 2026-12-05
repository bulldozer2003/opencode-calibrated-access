import { describe, expect, test } from "bun:test"
import { redactSecrets, redactText } from "../src/redact.ts"

describe("redactText — non-secret passthrough", () => {
  test("leaves an ordinary command byte-identical", () => {
    const command = "git status && npm install --save-dev typescript"
    const result = redactText(command)
    expect(result.text).toBe(command)
    expect(result.changed).toBe(false)
  })

  test("does not redact a non-secret key", () => {
    const command = "export DB_HOST=localhost && AUTHOR=John"
    expect(redactSecrets(command)).toBe(command)
  })

  test("does not treat the PWD env var as a secret", () => {
    const command = "export PWD=/home/user/project"
    expect(redactSecrets(command)).toBe(command)
  })

  test("leaves a legitimate long hash alone", () => {
    const command = "git show 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"
    expect(redactSecrets(command)).toBe(command)
  })

  test("leaves a URL with a long path segment alone", () => {
    const command = "curl https://example.com/objects/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b"
    expect(redactSecrets(command)).toBe(command)
  })
})

describe("redactText — key-value assignments", () => {
  test("redacts an export assignment, keeping the key", () => {
    const result = redactText("export API_KEY=sk-live-abcdef1234567890")
    expect(result.text).toBe("export API_KEY=[REDACTED]")
    expect(result.changed).toBe(true)
  })

  test("redacts a bare KEY=value assignment", () => {
    expect(redactSecrets("GITHUB_TOKEN=abc123")).toBe("GITHUB_TOKEN=[REDACTED]")
  })

  test("redacts a double-quoted value", () => {
    expect(redactSecrets(`PASSWORD="hunter2"`)).toBe("PASSWORD=[REDACTED]")
  })

  test("redacts a single-quoted value", () => {
    expect(redactSecrets(`PASSWORD='hunter2'`)).toBe("PASSWORD=[REDACTED]")
  })

  test("redacts a command-substitution value whole", () => {
    expect(redactSecrets("GITHUB_TOKEN=$(gh auth token)")).toBe("GITHUB_TOKEN=[REDACTED]")
  })
})

describe("redactText — CLI flags and headers", () => {
  test("redacts a --flag=value for a secret-named flag", () => {
    expect(redactSecrets("deploy --token=abc123 --region=us-east-1")).toBe("deploy --token=[REDACTED] --region=us-east-1")
  })

  test("redacts a hyphenated secret flag", () => {
    expect(redactSecrets("curl --api-key=secret-value https://x")).toBe("curl --api-key=[REDACTED] https://x")
  })

  test("redacts an Authorization header value", () => {
    expect(redactSecrets(`curl -H "Authorization: Bearer abc.def.ghi" https://api`)).toBe(
      `curl -H "Authorization: [REDACTED]" https://api`,
    )
  })

  test("redacts a secret-named custom header", () => {
    expect(redactSecrets(`curl -H "X-Api-Key: abc123" https://api`)).toBe(`curl -H "X-Api-Key: [REDACTED]" https://api`)
  })

  test("does not redact a non-secret header", () => {
    const command = `curl -H "Content-Type: application/json" https://api`
    expect(redactSecrets(command)).toBe(command)
  })

  test("does not redact a generic key: value in prose", () => {
    const command = "echo 'key: value'"
    expect(redactSecrets(command)).toBe(command)
  })

  test("does not redact a generic token: value in prose", () => {
    const command = "printf 'token: value'"
    expect(redactSecrets(command)).toBe(command)
  })

  test("still redacts a bare Authorization header", () => {
    expect(redactSecrets("Authorization: Bearer abc123")).toBe("Authorization: [REDACTED]")
  })

  test("still redacts a hyphenated secret header", () => {
    expect(redactSecrets("X-Auth-Token: abc123")).toBe("X-Auth-Token: [REDACTED]")
  })
})

describe("redactText — bare token shapes", () => {
  test("redacts a JWT literal", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
    expect(redactSecrets(`send ${jwt}`)).toBe("send [REDACTED]")
  })

  test("redacts a GitHub token prefix", () => {
    expect(redactSecrets("ghp_0123456789abcdefghijklmnopqrstuvwx")).toBe("[REDACTED]")
  })

  test("redacts an AWS access key id", () => {
    expect(redactSecrets("AKIAIOSFODNN7EXAMPLE")).toBe("[REDACTED]")
  })

  test("redacts a Slack token", () => {
    expect(redactSecrets("xoxb-123456789012-abcdefghijklmnop")).toBe("[REDACTED]")
  })

  test("redacts a Stripe live key", () => {
    expect(redactSecrets("sk_live_abcdefghijklmnop1234")).toBe("[REDACTED]")
  })
})

describe("redactText — .env-style content", () => {
  test("redacts secret lines in multi-line content", () => {
    const env = ["# comment", "DB_HOST=localhost", "DB_PASSWORD=supersecret", "API_KEY=abc123"].join("\n")
    const out = redactSecrets(env)
    expect(out).toContain("DB_HOST=localhost")
    expect(out).toContain("DB_PASSWORD=[REDACTED]")
    expect(out).toContain("API_KEY=[REDACTED]")
  })
})

describe("redactText — idempotence", () => {
  test("redacting twice equals redacting once", () => {
    const once = redactSecrets("export API_KEY=secret123 --token=zzz")
    expect(redactSecrets(once)).toBe(once)
  })

  test("reports changed:false on already-redacted text", () => {
    const once = redactSecrets("export API_KEY=secret123")
    const result = redactText(once)
    expect(result.text).toBe(once)
    expect(result.changed).toBe(false)
  })
})

describe("redactText — quoted dotted/dash-case assignments", () => {
  test("redacts a single-quoted WPA key in a uci heredoc", () => {
    const hex = "deadbeefcafebabe0123456789abcdef"
    const command = [
      "cat > /tmp/opencode/calib-router/wireless.uci <<'EOF'",
      `wireless.default_radio0.key='${hex}'`,
      "EOF",
    ].join("\n")
    const out = redactSecrets(command)
    expect(out).toContain("wireless.default_radio0.key=[REDACTED]")
    expect(out).not.toContain(hex)
  })

  test("redacts a secret-named yaml-style colon value", () => {
    const hex = "0123456789abcdef0123456789abcdef"
    expect(redactSecrets(`password: '${hex}'`)).toBe("password: [REDACTED]")
  })

  test("redacts a dash-case key with a base64-ish value", () => {
    const b64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldY"
    expect(redactSecrets(`wpa-passphrase='${b64}'`)).toBe("wpa-passphrase=[REDACTED]")
  })

  test("redacts a dotted key with a single-quoted vendor token", () => {
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwx"
    expect(redactSecrets(`wireless.default.key='${token}'`)).toBe("wireless.default.key=[REDACTED]")
  })
})

describe("redactText — quoted colon values on header-shaped keys", () => {
  test("consumes a single-quoted hex value on a hyphenated secret header name", () => {
    const hex = "0123456789abcdef0123456789abcdef"
    const out = redactSecrets(`X-Api-Key: '${hex}'`)
    expect(out).toBe("X-Api-Key: [REDACTED]")
    expect(out).not.toContain(hex)
  })

  test("consumes a single-quoted hex value on Authorization", () => {
    const hex = "fedcba9876543210fedcba9876543210"
    const out = redactSecrets(`Authorization: '${hex}'`)
    expect(out).toBe("Authorization: [REDACTED]")
    expect(out).not.toContain(hex)
  })
})

describe("redactText — quoted non-secret passthrough", () => {
  test("leaves a short quoted numeric value after a bare key", () => {
    const command = "channel='36'"
    expect(redactSecrets(command)).toBe(command)
  })

  test("leaves a short quoted word value after a bare key", () => {
    const command = "mode='sta'"
    expect(redactSecrets(command)).toBe(command)
  })

  test("leaves a short quoted value after a dotted non-secret key", () => {
    const command = "wireless.default_radio0.channel='36'"
    expect(redactSecrets(command)).toBe(command)
  })

  // Kills a mutation that drops the isDottedOrDashKey guard from the `=` rule and
  // lets the value gate alone fire: a single-segment non-secret key with a
  // secret-shaped single-quoted value must stay untouched.
  test("leaves a secret-shaped quoted value after a single-segment non-secret key", () => {
    const command = "channel='0123456789abcdef0123456789abcdef'"
    expect(redactSecrets(command)).toBe(command)
  })

  test("leaves prose key: value and token: value unquoted", () => {
    expect(redactSecrets("key: value")).toBe("key: value")
    expect(redactSecrets("token: value")).toBe("token: value")
  })

  test("leaves a non-secret-shaped quoted value after a secret-named key", () => {
    const command = "password: 'value'"
    expect(redactSecrets(command)).toBe(command)
  })
})

describe("redactText — quoted shape idempotence", () => {
  test("redacting the new shapes twice equals redacting once", () => {
    const input = [
      "wireless.default_radio0.key='deadbeefcafebabe0123456789abcdef'",
      "password: '0123456789abcdef0123456789abcdef'",
      "wpa-passphrase='QUJDREVGR0hJSktMTU5PUFFSU1RVVldY'",
      "wireless.default.key='ghp_0123456789abcdefghijklmnopqrstuvwx'",
    ].join("\n")
    const once = redactSecrets(input)
    expect(redactSecrets(once)).toBe(once)
  })

  test("reports changed:true once and changed:false after", () => {
    const input = "password: '0123456789abcdef0123456789abcdef'"
    const first = redactText(input)
    expect(first.changed).toBe(true)
    expect(redactText(first.text).changed).toBe(false)
  })
})
