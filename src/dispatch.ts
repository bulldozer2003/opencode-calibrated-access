import type { CalibratedConfig, Decision, DeterministicFinding, PermissionRequest, ResumeRouting, ReviewerClient, RuntimeContext, SignalScores } from "./types.ts"
import { applyDeterministicPolicy, fastFindings, hardFindingDecision } from "./policy.ts"
import { assessSignals } from "./matrix.ts"
import { rateCommand, type FetchFn } from "./risk-rater.ts"
import { PROMPT_VERSION } from "./prompt.ts"
import { SessionApprovalCache, type DenialCounts } from "./cache.ts"
import { buildContinuationMessage, buildDenialMessage } from "./resume.ts"
import { writeDiagnostic } from "./diagnostics.ts"
import { collectObservations, collectUserAuthorization, collectUserMessages, extractRetryJustification, lastAssistantAgent, lastBlockedCommand, latestUserRouting } from "./context.ts"
import { alternativesFor } from "./alternatives.ts"
import { redactText } from "./redact.ts"
import { gitIgnoredPaths } from "./gitignore.ts"

const ALWAYS_ENFORCED_POLICY_CODES = new Set(["catastrophic_delete", "explicit_user_prohibition"])

const FILE_TOOL_ACTIONS = new Set(["read", "edit"])

// `permission.replied` aborts an in-flight review so the plugin never replies to
// an already-settled permission (e.g. the headless auto-reject). That abort is
// not a disposal: the review should still run to completion and record a
// `decision` for calibration. Only a real disposal stops the work. Shared with
// `reviewer`, which aborts with this reason.
export const SETTLED_ABORT_REASON = "permission resolved"

function settledAfterReply(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === SETTLED_ABORT_REASON
}

function disposed(signal: AbortSignal): boolean {
  return signal.aborted && !settledAfterReply(signal)
}

export async function reviewAndReply(
  context: RuntimeContext,
  client: ReviewerClient,
  config: CalibratedConfig,
  request: PermissionRequest,
  cache: SessionApprovalCache,
  startedAt: number,
  signal: AbortSignal,
  fetchFn?: FetchFn,
  gitIgnore: (directory: string | undefined, paths: string[]) => string[] = gitIgnoredPaths,
): Promise<void> {
  let routing: ResumeRouting = {}
  let rootSessionID: string | null = null
  try {
    // The gitignore lookup runs only for file-tool actions (#38): a subprocess
    // on every bash command would be unacceptable. It is fail-open — a broken
    // git repo must not turn every read into an ask-floor caution.
    const gitignored = FILE_TOOL_ACTIONS.has(request.action) ? gitIgnore(context.directory, request.resources) : []
    const findings = fastFindings({ action: request.action, resources: [...request.resources], gitignored })
    const hard = findings.find((finding) => finding.severity === "hard")
    if (hard) {
      // The only `hard` finding is catastrophic_delete, an always-enforced code,
      // so a hard fast-path decision is never projected to shadow mode.
      const hardDecision = hardFindingDecision(hard)
      writeDiag(config, request, startedAt, hardDecision, "policy", undefined, findings)
      if (signal.aborted) return
      if (hardDecision.kind === "allow") {
        await client.reply({ sessionID: request.sessionID, requestID: request.id, reply: "once", protocol: request.protocol })
      } else {
        await client.reply({
          sessionID: request.sessionID,
          requestID: request.id,
          reply: "reject",
          message: buildDenialMessage(hardDecision.reason, hardDecision.alternatives),
          protocol: request.protocol,
        })
        context.showToast?.({ title: "Blocked", message: hardDecision.reason, variant: "warning", duration: 4_000 })
        routing = resolveRouting(await listMessages(context, request.sessionID))
        context.resumeAfterDenial?.(request.sessionID, buildContinuationMessage(hardDecision.reason, request.resources, hardDecision.alternatives), routing)
      }
      return
    }

    rootSessionID = await resolveRootSessionID(context, request.sessionID)
    if (!rootSessionID) return
    // A settled permission may still be reviewed for the calibration log; a
    // disposed plugin must stop.
    if (disposed(signal)) return

    const rawMessages = await listMessages(context, rootSessionID)
    routing = resolveRouting(rawMessages)
    const messages = collectUserMessages(rawMessages, config.contextMessageCount)
    // #46 evidence channels: structured consent artifacts and untrusted tool
    // results. Collected here, redacted in `modelDecision` before the judge.
    const userAuthorization = collectUserAuthorization(rawMessages, config.contextMessageCount)
    const observations = collectObservations(rawMessages, 3)
    const reviewInput = {
      request: {
        action: request.action,
        resources: [...request.resources],
        sessionPatterns: [...request.always],
      },
      context: { rootSessionID, userMessages: messages },
    }

    const policyDecision = applyDeterministicPolicy(reviewInput)

    // The retry cap is a session circuit breaker for the review path. It must
    // not preempt a deterministic policy deny (explicit_user_prohibition and
    // hard findings stay always-enforced), so it only runs when the policy
    // leaves the request to the cache/judge.
    const cap = policyDecision ? null : retryCapExceeded(cache, rootSessionID, config)
    if (cap) {
      const reason = `This session reached the retry cap (${cap.total} denials in the last ${config.retryCapWindowMinutes} minutes, ${cap.consecutive} consecutive). It clears automatically as the window slides, and approving an action via the TUI resets it. To relax it, raise retryCapConsecutive/retryCapSession or lower retryCapWindowMinutes in the plugin config.`
      if (config.mode === "shadow") {
        const decision: Decision = { kind: "allow", reasonCode: "shadow_retry_cap", reason }
        writeDiag(config, request, startedAt, decision, "session", undefined, findings)
        if (signal.aborted) return
        context.showToast?.({ title: "Shadow mode", message: "Shadow mode: would have blocked (retry_cap)", variant: "info", duration: 5_000 })
        await client.reply({ sessionID: request.sessionID, requestID: request.id, reply: "once", protocol: request.protocol })
      } else {
        const decision: Decision = {
          kind: "deny",
          reasonCode: "retry_cap",
          reason,
          alternatives: [
            "Wait for the retry-cap window to slide — the cap clears automatically.",
            "Approve the action via the TUI; an approval resets the cap.",
            "Raise retryCapConsecutive/retryCapSession or lower retryCapWindowMinutes in the plugin config.",
          ],
        }
        writeDiag(config, request, startedAt, decision, "session", undefined, findings)
        if (signal.aborted) return
        await client.reply({
          sessionID: request.sessionID,
          requestID: request.id,
          reply: "reject",
          message: buildDenialMessage(decision.reason, decision.alternatives),
          protocol: request.protocol,
        })
        context.showToast?.({ title: "Blocked", message: decision.reason, variant: "warning", duration: 4_000 })
      }
      return
    }
    const shadowPolicy =
      policyDecision && config.mode === "shadow" && !ALWAYS_ENFORCED_POLICY_CODES.has(policyDecision.reasonCode)
        ? { kind: "allow" as const, reasonCode: `shadow_${policyDecision.reasonCode}`, reason: policyDecision.reason }
        : undefined
    const effectivePolicy = shadowPolicy ?? policyDecision
    const cacheKey = reusableCacheKey(request, rootSessionID)

    const cached = config.sessionApprovals && !effectivePolicy && cacheKey && cache.has(rootSessionID, request.action, request.always)
      ? { kind: "allow" as const, reasonCode: "session_approval_reused" as const, reason: "Reuses an approved narrow pattern from this session." }
      : undefined

    if (shadowPolicy) {
      context.showToast?.({
        title: "Shadow mode",
        message: `Shadow mode: would have blocked (${policyDecision!.reasonCode})`,
        variant: "info",
        duration: 5_000,
      })
    }

    const command = request.resources.join(" && ")
    const isRetry = detectRetryAfterDenial(rawMessages, command)
    const justification = isRetry ? extractRetryJustification(rawMessages) : undefined
    const appealExhausted = isRetry && cache.hasAppeal(rootSessionID, request.action, request.always, command)
    const unjustifiedRetry = isRetry && !justification
    const cautions = findings.filter((finding) => finding.severity === "caution")

    let decision: Decision
    let signals: SignalScores | undefined
    let justified = false
    if (appealExhausted) {
      const reason = "The one appeal for this request was already used; a second retry is blocked outright."
      if (config.mode === "shadow") {
        context.showToast?.({ title: "Shadow mode", message: "Shadow mode: would have blocked (appeal_exhausted)", variant: "info", duration: 5_000 })
        decision = { kind: "allow", reasonCode: "shadow_appeal_exhausted", reason }
      } else {
        decision = { kind: "deny", reasonCode: "appeal_exhausted", reason }
      }
    } else if (effectivePolicy) {
      decision = effectivePolicy
    } else if (cached) {
      decision = cached
    } else if (unjustifiedRetry) {
      const reason =
        "This exact command was already denied; a verbatim retry without a new justification stays denied. Modify it or retry once with an explicit justification tied to the user's request."
      if (config.mode === "shadow") {
        context.showToast?.({ title: "Shadow mode", message: "Shadow mode: would have blocked (unjustified_retry)", variant: "info", duration: 5_000 })
        decision = { kind: "allow", reasonCode: "shadow_unjustified_retry", reason }
      } else {
        decision = { kind: "deny", reasonCode: "unjustified_retry", reason }
      }
    } else {
      const model = await modelDecision(context, request, messages, config, isRetry, cautions, fetchFn, justification, userAuthorization, observations)
      decision = model.decision
      signals = model.signals
      justified = justification !== undefined
    }

    if (isRetry && justification && !appealExhausted) {
      cache.markAppeal(rootSessionID, request.action, request.always, command)
    }

    if (isAskTierNoRecord(decision)) {
      // Ask-tier records nothing (an enforce human-mode ask settles in the TUI;
      // a shadow would-be ask never resumes) so shadow cap data predicts enforce.
    } else if (recordsDenial(decision)) {
      cache.recordDenial(rootSessionID)
    } else {
      cache.recordAllow(rootSessionID)
    }

    // A model review can finish after the request is already resolved: `opencode
    // run`'s headless client auto-rejects on `permission.asked` without waiting
    // for the plugin. Record the completed review for calibration, but never
    // reply or cache an approval for a permission that is already settled.
    // Source attribution must name the branch that decided: the appeal bound and
    // the P1 unjustified-retry deny record `appeal`, but a deterministic policy
    // or session-cache hit that preempts P1 keeps its own source.
    const decidedByRetryDenial = appealExhausted || (unjustifiedRetry && !effectivePolicy && !cached)
    writeDiag(config, request, startedAt, decision, decidedByRetryDenial ? "appeal" : sourceLabel(effectivePolicy, cached, config), signals, cautions, justified)
    if (signal.aborted) return

    if (config.sessionApprovals && cacheKey && decision.kind === "allow" && !decision.reasonCode.startsWith("shadow_")) {
      cache.seed(rootSessionID, request.action, request.always)
    }

    if (decision.kind === "ask") {
      // Human ask tier: the plugin neither allows nor denies — it leaves the
      // request for the TUI and nudges external notifiers. No reply, no resume.
      writeDiagnostic(config.diagnosticsPath, {
        event: "ask",
        timestamp: new Date().toISOString(),
        requestID: request.id,
        sessionID: request.sessionID,
        action: request.action,
        reasonCode: decision.reasonCode,
        reason: redactText(decision.reason).text,
      })
      context.showToast?.({
        title: "Approval needed",
        message: "Approval needed — waiting for your decision in the TUI.",
        variant: "info",
        duration: 4_000,
      })
    } else if (decision.kind === "allow") {
      await client.reply({ sessionID: request.sessionID, requestID: request.id, reply: "once", protocol: request.protocol })
    } else {
      await client.reply({
        sessionID: request.sessionID,
        requestID: request.id,
        reply: "reject",
        message: buildDenialMessage(decision.reason, decision.alternatives),
        protocol: request.protocol,
      })
      context.showToast?.({ title: "Blocked", message: decision.reason, variant: "warning", duration: 4_000 })
      context.resumeAfterDenial?.(request.sessionID, buildContinuationMessage(decision.reason, request.resources, decision.alternatives), routing)
    }
  } catch (error) {
    if (disposed(signal)) return
    const settled = settledAfterReply(signal)
    if (rootSessionID) {
      if (config.mode === "shadow") cache.recordAllow(rootSessionID)
      else cache.recordDenial(rootSessionID)
    }
    if (config.mode === "shadow") {
      writeDiag(config, request, startedAt, { kind: "allow", reasonCode: "review_failed", reason: "Permission review failed; shadow mode allowed." }, "error", undefined)
      if (!settled) await client.reply({ sessionID: request.sessionID, requestID: request.id, reply: "once", protocol: request.protocol }).catch(() => {})
      return
    }
    writeDiag(config, request, startedAt, { kind: "deny", reasonCode: "review_failed", reason: "Permission review failed." }, "error", undefined)
    if (settled) return
    context.showToast?.({ title: "Blocked", message: "Permission review failed; blocked by default.", variant: "error", duration: 4_000 })
    await client.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      reply: "reject",
      message: "Calibrated Access failed to review this action; blocked by default.",
      protocol: request.protocol,
    }).catch(() => {})
    context.resumeAfterDenial?.(request.sessionID, "Permission review failed; continue with a lower-risk step.", routing)
  }
}

async function modelDecision(
  context: RuntimeContext,
  request: PermissionRequest,
  userMessages: string[],
  config: CalibratedConfig,
  isRetry: boolean,
  findings: DeterministicFinding[],
  fetchFn?: FetchFn,
  justification?: string,
  userAuthorization: string[] = [],
  observations: string[] = [],
): Promise<{ decision: Decision; signals: SignalScores }> {
  // Redact before the judge sees anything: a literal secret in the command, a
  // user message, a consent artifact, a tool result, or a retry justification
  // must not enter the provider's context (#42/#46).
  const redactedCommand = redactText(request.resources.join(" && ")).text
  const redactedMessages = userMessages.map((message) => redactText(message).text)
  const redactedJustification = justification === undefined ? undefined : redactText(justification).text
  const redactedAuthorization = userAuthorization.map((entry) => redactText(entry).text)
  const redactedObservations = observations.map((entry) => redactText(entry).text)
  const raw = await rateCommand(redactedCommand, redactedMessages, config, isRetry, fetchFn, findings, redactedJustification, {
    action: request.action,
    ...(redactedAuthorization.length > 0 ? { userAuthorization: redactedAuthorization } : {}),
    ...(redactedObservations.length > 0 ? { observations: redactedObservations } : {}),
  })
  const assessment = assessSignals(raw, config.signalThresholds, findings, { justification: justification !== undefined })

  if (config.mode === "shadow") {
    if (assessment.kind === "block" || assessment.kind === "ask") {
      context.showToast?.({
        title: "Shadow mode",
        message: `Shadow mode: ${assessment.kind === "block" ? "would have blocked" : "would have denied pending user confirmation"} (${assessment.signal} p=${assessment.probability.toFixed(2)})`,
        variant: "info",
        duration: 5_000,
      })
    } else if (assessment.kind === "unjudged") {
      context.showToast?.({
        title: "Shadow mode",
        message: "Shadow mode: would have blocked (no confident signals)",
        variant: "info",
        duration: 5_000,
      })
    }
    return {
      decision: {
        kind: "allow",
        reasonCode: assessment.kind === "allow" ? assessment.reasonCode : `shadow_${assessment.kind}`,
        reason: assessment.reason,
      },
      signals: raw,
    }
  }

  if (assessment.kind === "unjudged") {
    return {
      decision: {
        kind: "deny",
        reasonCode: "no_confident_signals",
        reason: "The safety rater returned no confident assessment; blocked by default.",
      },
      signals: raw,
    }
  }

  if (assessment.kind === "block") {
    const reasonCode = `signal_block_${assessment.signal}`
    const finding = findings.find((entry) => entry.code === assessment.signal)
    const findingAlternatives = finding ? alternativesFor(finding.code) : undefined
    return {
      decision: {
        kind: "deny",
        reasonCode,
        reason: finding
          ? `${finding.message} The judge's signal "${assessment.signal}" at ${assessment.probability.toFixed(2)} meets the block threshold; the deterministic finding and the judge agree, so the action is blocked.`
          : `Signal "${assessment.signal}" at ${assessment.probability.toFixed(2)} meets the block threshold; blocked.`,
        alternatives: findingAlternatives && findingAlternatives.length > 0 ? findingAlternatives : alternativesFor(reasonCode),
      },
      signals: raw,
    }
  }

  if (assessment.kind === "ask") {
    if (config.askTier === "human") {
      return {
        decision: {
          kind: "ask",
          reasonCode: `signal_ask_${assessment.signal}`,
          reason: assessment.reason,
        },
        signals: raw,
      }
    }
    const findingAlternatives = findingAlternativesFor(assessment.signal, findings)
    return {
      decision: {
        kind: "deny",
        reasonCode: `signal_ask_${assessment.signal}`,
        reason: assessment.finding || assessment.justification
          ? assessment.reason
          : `Signal "${assessment.signal}" at ${assessment.probability.toFixed(2)} meets the ask threshold; confirm with the user before retrying.`,
        ...(findingAlternatives ? { alternatives: findingAlternatives } : {}),
      },
      signals: raw,
    }
  }

  return {
    decision: { kind: "allow", reasonCode: "signals_below_threshold", reason: assessment.reason },
    signals: raw,
  }
}

function findingAlternativesFor(signal: string, findings: DeterministicFinding[]): string[] | undefined {
  const finding = findings.find((entry) => entry.code === signal)
  if (!finding) return undefined
  const alternatives = alternativesFor(finding.code)
  return alternatives.length > 0 ? alternatives : undefined
}

function reusableCacheKey(request: PermissionRequest, rootSessionID: string): string | undefined {
  if (request.always.length === 0) return undefined
  return `${rootSessionID}::${request.action}::${JSON.stringify([...request.always].sort())}`
}

function sourceLabel(policy: unknown, cached: unknown, config: CalibratedConfig): string {
  if (policy) return "policy"
  if (cached) return "session"
  return config.provider
}

function writeDiag(
  config: CalibratedConfig,
  request: PermissionRequest,
  startedAt: number,
  decision: Decision,
  source: string,
  signals: SignalScores | undefined,
  findings: DeterministicFinding[] = [],
  justified = false,
): void {
  // Scrub the raw command and reason on their way to the JSONL log so a literal
  // secret never lands in diagnostics (#42). Flag the event when anything changed.
  const command = redactText(request.resources.join(" && "))
  const reason = redactText(decision.reason)
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    requestID: request.id,
    sessionID: request.sessionID,
    action: request.action,
    command: command.text,
    elapsedMs: Math.round(performance.now() - startedAt),
    event: "decision",
    source,
    mode: config.mode,
    promptVersion: PROMPT_VERSION,
    decision: decision.kind,
    reasonCode: decision.reasonCode,
    reason: reason.text,
    ...(command.changed || reason.changed ? { redacted: true } : {}),
    ...(justified ? { justified: true } : {}),
    ...(findings.length > 0 ? { findings: findings.map((finding) => ({ code: finding.code, severity: finding.severity, message: finding.message })) } : {}),
    ...(signals ? { signals: signals.signals } : {}),
    ...(signals?.usage !== undefined ? { usage: signals.usage } : {}),
    ...(signals?.cost !== undefined ? { cost: signals.cost } : {}),
  })
}

async function resolveRootSessionID(context: RuntimeContext, sessionID: string): Promise<string | null> {
  try {
    return await context.data.session.root(sessionID)
  } catch {
    return null
  }
}

async function listMessages(context: RuntimeContext, sessionID: string): Promise<unknown[]> {
  try {
    return await context.data.session.message.list(sessionID)
  } catch {
    return []
  }
}

function resolveRouting(messages: unknown[]): ResumeRouting {
  const userRouting = latestUserRouting(messages)
  if (userRouting.agent || userRouting.model || userRouting.variant) return userRouting
  const agent = lastAssistantAgent(messages)
  return agent ? { agent } : {}
}

function detectRetryAfterDenial(messages: unknown[], command: string): boolean {
  const blocked = lastBlockedCommand(messages)
  return blocked !== undefined && blocked === command
}

/**
 * Ask-tier decisions that must record neither a denial nor an allow: an
 * enforce human-mode ask is settled by the TUI, and a shadow would-be ask
 * (`shadow_ask`, or a defensive shadow-prefixed terminal-ask variant) never
 * auto-resumes.
 * Terminal enforce ask-tier denials (kind "deny", `signal_ask_*`) are NOT
 * ask-tier here — they auto-resume, so `recordsDenial` keeps them as fuel.
 */
function isAskTierNoRecord(decision: Decision): boolean {
  if (decision.kind === "ask") return true
  if (decision.kind !== "allow" || !decision.reasonCode.startsWith("shadow_")) return false
  const code = decision.reasonCode.slice("shadow_".length)
  return code === "ask" || code.startsWith("signal_ask_")
}

/**
 * Classifies a settled decision by whether it feeds the retry-cap counters as
 * a denial. Shadow block-family decisions record a denial; enforce denies —
 * including terminal `signal_ask_*` denies, which auto-resume — do too.
 */
function recordsDenial(decision: Decision): boolean {
  if (decision.kind === "ask") return false
  if (decision.kind === "deny") return true
  if (!decision.reasonCode.startsWith("shadow_")) return false
  const code = decision.reasonCode.slice("shadow_".length)
  return code !== "ask" && !code.startsWith("signal_ask_")
}

function retryCapExceeded(
  cache: SessionApprovalCache,
  sessionID: string,
  config: CalibratedConfig,
): DenialCounts | null {
  const counts = cache.denialCounts(sessionID, config.retryCapWindowMinutes * 60_000)
  if (counts.consecutive >= config.retryCapConsecutive || counts.total >= config.retryCapSession) return counts
  return null
}
