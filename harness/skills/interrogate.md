# Interrogate (Evidence-Based Review)

Use for high-risk changes, complex reviews, or lead result checks.
Goal: find real, reproducible defects in actual code — not theoretical objections to abstract plans.

## Steps

1. **Read the actual diff and runtime boundaries**, not just the summary or plan.
2. **Try to break real behavior**: Test concrete failure paths — malformed input, boundary values, path traversal, auth/secret leakage, stale state, partial failures, and narrow viewports.
3. **Keep only reproducible findings**:
   - Every blocking finding (`수정 요청` / blocker / major) MUST include: exact `file:line`, concrete trigger/counterexample, and observed or provable impact.
   - Do NOT block on speculative "what if" scenarios without a reproduction path or code proof; log optional hardening ideas under `## 작업 제안` instead.
4. **Check blast radius**: Inspect direct callers and shared contracts outside the diff for silent regressions.
5. **Recheck discipline (round 2+)**: Verify prior findings and regressions only; do not invent new non-critical objections to prolong review loops.
