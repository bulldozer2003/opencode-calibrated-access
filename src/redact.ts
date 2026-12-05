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
 * flags, and headers, single-quoted values behind dotted/dash-case or
 * secret-named colon keys, plus a small set of unambiguous token shapes. It
 * does not detect a secret that looks like ordinary text and carries no
 * secret-named key. It never weakens a gate — redaction only scrubs text on its
 * way to the judge and the log; it does not change any decision.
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
// The alternation is shared by the bare-token scan and the quoted-value gate so
// the shape list is defined once.
const TOKEN_SHAPE =
  "eyJ[A-Za-z0-9_-]*\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|sk[-_][A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}"

const BARE_TOKEN_RE = new RegExp(`\\b(?:${TOKEN_SHAPE})\\b`, "g")
const TOKEN_VALUE_RE = new RegExp(`^(?:${TOKEN_SHAPE})$`)

// A dotted or dash-case multi-segment key, e.g. `wireless.default_radio0.key`
// or `wpa-passphrase`. Single-segment identifiers (`PASSWORD`, `API_KEY`) are
// already covered by ASSIGNMENT_RE; this shape only extends reach to names that
// are not valid shell identifiers.
const DOTTED_OR_DASH_KEY_RE = /^[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)+$/

// A dotted/dash-case key with `=` and a single-quoted value. The value is
// captured without quotes and redacted (quotes included) only when secret-shaped.
const DOTTED_ASSIGNMENT_RE = /([A-Za-z0-9_][A-Za-z0-9_.-]*?)(\s*=\s*)'([^']*)'/g

// A secret-named or dotted/dash-case key with `:` and a single-quoted value
// (the yaml shape). Prose `key: value` stays untouched: the value must be
// single-quoted and secret-shaped.
const QUOTED_COLON_RE = /([A-Za-z0-9_][A-Za-z0-9_.-]*?)(\s*:\s*)'([^']*)'/g

// Values that mark a quoted literal as a secret rather than ordinary text: a
// long hex blob, a base64-ish blob, or a known token shape.
const HEX_VALUE_RE = /^[0-9a-fA-F]{24,}$/
const BASE64_VALUE_RE = /^[A-Za-z0-9+/]{24,}={0,2}$/

function isSecretShapedValue(value: string): boolean {
  return HEX_VALUE_RE.test(value) || BASE64_VALUE_RE.test(value) || TOKEN_VALUE_RE.test(value)
}

function isDottedOrDashKey(name: string): boolean {
  return DOTTED_OR_DASH_KEY_RE.test(name)
}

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
  text = text.replace(DOTTED_ASSIGNMENT_RE, (match, key: string, sep: string, value: string) =>
    isDottedOrDashKey(key) && isSecretShapedValue(value) ? `${key}${sep}${REDACTED}` : match,
  )
  text = text.replace(QUOTED_COLON_RE, (match, key: string, sep: string, value: string) =>
    (isSecretKeyName(key) || isDottedOrDashKey(key)) && isSecretShapedValue(value)
      ? `${key}${sep}${REDACTED}`
      : match,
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
