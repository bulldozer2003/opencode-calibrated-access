/**
 * Deterministic, pattern-based secret redactor.
 *
 * Two leaks motivated this module (#42): `writeDiag` logged the raw command and
 * `rateCommand` sent the raw command (and user messages) to the judge. A literal
 * secret in a command therefore entered both the JSONL log and the provider
 * context. This redactor replaces secret-looking *values* with `[REDACTED]`
 * before either sink sees them, keeping the key so the action stays legible.
 *
 * It is pattern-based, not a vault: it recognises secret-named assignments,
 * flags, and headers, plus a small set of unambiguous token shapes. It does not
 * detect a secret that looks like ordinary text and carries no secret-named
 * key. It never weakens a gate — redaction only scrubs text on its way to the
 * judge and the log; it does not change any decision.
 */

export interface Redaction {
  text: string
  changed: boolean
}

/** Lowercased name tokens that mark a key/flag/header as secret-bearing. */
const SECRET_TOKENS = new Set([
  "key",
  "apikey",
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "credential",
  "credentials",
  "bearer",
  "authorization",
])

const REDACTED = "[REDACTED]"

// A shell assignment `KEY=value` at the start of a line or after a separator,
// with an optional `export`/`declare` handled by the surrounding token. The
// value may be double-quoted, single-quoted, a command substitution, or a bare
// token.
const ASSIGNMENT_RE =
  /(^|[\s;|&(?])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;|&()]+)/gm

// A long-form CLI flag `--flag=value`.
const FLAG_RE = /(--[A-Za-z][A-Za-z0-9-]*)=("[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;|&()]+)/g

// A `Name: value` header (e.g. `Authorization: Bearer …`, `X-Api-Key: …`).
const HEADER_RE = /([A-Za-z0-9-]+)(\s*:\s*)([^"'\r\n]+)/g

// Unambiguous token shapes: a JWT and a small set of vendor-prefixed tokens.
const BARE_TOKEN_RE =
  /\b(?:eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|sk[-_][A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,})\b/g

/** Split a key/flag/header name into lowercased word tokens. */
function keyTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((token) => token.toLowerCase())
    .filter((token) => token.length > 0)
}

function isSecretKeyName(name: string): boolean {
  return keyTokens(name).some((token) => SECRET_TOKENS.has(token))
}

/**
 * A header is redacted only when its name is credential-bearing *and* looks
 * like a header rather than prose. HTTP auth headers are either the standard
 * `Authorization` (one word) or a hyphenated vendor header (`X-Api-Key`,
 * `X-Auth-Token`, `Api-Key`). A bare secret word used as a prose label
 * (`echo 'key: value'`) is not a header and is left alone; the same secret in
 * assignment (`KEY=…`), flag (`--key=…`), or `.env` position is still caught.
 */
function isSecretHeaderName(name: string): boolean {
  if (!isSecretKeyName(name)) return false
  return name.includes("-") || name.toLowerCase() === "authorization"
}

function applyRedactions(input: string): string {
  let text = input
  text = text.replace(ASSIGNMENT_RE, (match, lead: string, key: string) =>
    isSecretKeyName(key) ? `${lead}${key}=${REDACTED}` : match,
  )
  text = text.replace(FLAG_RE, (match, flag: string) =>
    isSecretKeyName(flag) ? `${flag}=${REDACTED}` : match,
  )
  text = text.replace(HEADER_RE, (match, name: string, sep: string) =>
    isSecretHeaderName(name) ? `${name}${sep}${REDACTED}` : match,
  )
  text = text.replace(BARE_TOKEN_RE, REDACTED)
  return text
}

/**
 * Redact secret-looking literals, reporting whether anything changed. The
 * result is idempotent: redacting already-redacted text is a no-op with
 * `changed: false`.
 */
export function redactText(input: string): Redaction {
  const text = applyRedactions(input)
  return { text, changed: text !== input }
}

/** Convenience wrapper returning only the redacted text. */
export function redactSecrets(input: string): string {
  return redactText(input).text
}
