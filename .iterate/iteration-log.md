# Iteration log — SCOPE-50a1c9e2 (retry-cap circuit breaker fix, #50)

- windowed-total-cache (2026-12-05): denial timestamps pruned by a sliding window; both consecutive and total derived from the pruned list; TUI add clears the whole entry, judge recordAllow resets consecutive via lastAllowAt; updated the old latch test; +2 tests.
- cap-verdict-records-nothing (2026-12-05): removed the self-reinforcing recordDenial in the retry-cap branch; the breaker freezes at latch values; +1 test.
- mode-aligned-recording (2026-12-05): recording branch classifies by effective outcome — enforce ask / shadow ask record nothing, shadow block-family records a denial, enforce denies unchanged; replaced isWouldDeny with recordsDenial + ask-tier no-record; +4 tests.
- window-config-knob (2026-12-05): added retryCapWindowMinutes (positiveInteger, default 60) to config/types; retryCapExceeded now windows denialCounts; cap reason/alternatives state N-in-window, auto-clear, TUI reset, and the relaxation knobs; +5 tests (incl. mechanical risk-rater config literal).
- calibration-operational-bucket (2026-12-05): DecisionRecord.operational (shadow prefix stripped, OPERATIONAL_REASON_CODES exported); operational decisions excluded from signalDistributions/nearThreshold/candidateThresholds/reviewQueues; CalibrationReport.operational summary + deterministic report line; +5 tests.
- docs (2026-12-05): README retry-cap window/auto-clear/TUI-unlatch/recording-alignment + ask-tier whole-breaker reset + retryCapWindowMinutes table row; CHANGELOG Unreleased entry; skills/calibration SKILL.md operational deliverable line; 645 tests.
complete (2026-12-05): all scope criteria passed, verification green.
- plugin-seed-split (2026-12-05): split cache.add (TUI: seeds store + clears the whole breaker) from new cache.seed (plugin path: seeds store only, counters untouched); dispatch seeding now uses seed, so a plugin-path allow no longer wipes the session total; +1 dispatch test (plugin-path allow with a non-empty always pattern keeps total).
- tui-reset-test-rename (2026-12-05): renamed the cache test to "a TUI approval (cache.add) resets the whole breaker" to state what it pins; assertion unchanged.
- docs-verify (2026-12-05): re-checked the README retry-cap section, the config-table retryCapConsecutive row, and the CHANGELOG TUI-unlatch sentence against the split; all now state the mechanics correctly (plugin-path allow resets consecutive only, human Always-allow resets the whole breaker); no doc edits needed.
complete (2026-12-05): all scope criteria passed, verification green.
