# Stage 40 — Review

Entry status: `verified`. Exit status: `reviewed`.

Review the applicable perspectives below yourself in the current session. Always check the requested behavior against evidence. Do not start a default reviewer group. Only use a read-only independent reviewer when explicitly required or when the PM identifies a material risk not covered by a lead. Share only the relevant change, context and evidence. Do not repeat valid reviews for unchanged behavior.

| Perspective | Scope | Brief |
|---|---|---|
| Architecture | Only when module boundaries change | Responsibility boundaries, coupling, unintended side effects |
| Security | Only when auth, inputs, files, secrets or external calls change | Authz, input/path validation, secrets, external boundaries |
| Spec | Always | Compare diff and tests against acceptance criteria; flag unrequested scope |
| Data / DB | Skip if no schema, migration or query change | Data compatibility, safe migration, query correctness |

Record findings as: `severity (blocker|major|minor) — file:line — problem — why it fails`. "No findings" is a valid answer.

Then:
1. Check each blocker/major finding against the code yourself; when it claims runtime behaviour, run it (a reviewer has reported a value that was actually `undefined`). The same holds for your own claim that a cap or limit bounds run time: time a worst-case input. Drop findings that are wrong and say why in `runs/<id>/review.md`.
2. Confirmed blocker/major: return to stage 20 within scope, then re-run affected tests and review only affected risks, keeping mandatory coverage.
   A guard/lint test's known blind spot is not accepted because no current file uses it: fix it, or add a fixture that records the miss.
3. Minor: fix if it takes one edit, otherwise list it under "Risks" for the PR body.
4. If the same cause survives two attempts, stop retrying. Record a different design and a focused acceptance test with the PM. Escalate unresolved blockers. Do not advance with unresolved blockers or major findings.
5. Write `runs/<id>/review.md` (findings, decision per finding). Set `status: reviewed`, continue to stage 50.
