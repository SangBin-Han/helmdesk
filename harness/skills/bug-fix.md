# Scientific Bug Fix

Use for non-trivial bugs, regressions, or flaky failures.
Goal: fix the verified root cause with the smallest justified diff — never guess.

## Steps

1. **Reproduce first**: Trigger the exact failure locally (or with a failing unit test / real UI step) before editing production code. Record the observed symptom.
2. **Form and eliminate hypotheses**: List 2–3 plausible causes and rule them out with runtime evidence (logs, state inspection, targeted checks) until one root cause remains.
3. **Minimal fix + regression test**: Change only what is needed to fix the root cause. Add a focused regression test (or add a case to the project's reusable verify script) so the same bug cannot silently return. Before the PR, search sibling components for the same pattern and fix or list each one in the plan scope, so a twin is not found after the PR is open.
4. **Re-run original reproduction**: Repeat the exact step from step 1 and confirm the failure is gone and adjacent behavior still passes.
5. **Stop rule**: After 2 failed attempts on the same cause, stop guessing — report the ruled-out hypotheses, missing evidence, and proposed next step to the PM.
