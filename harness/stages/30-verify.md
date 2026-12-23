# Stage 30 — Verify

Entry status: `implemented`. Exit status: `verified`.

1. Run the verify commands from `harness/repos/<repo>.md`, in the listed order, inside the worktree. Run long commands in the background. Run tsc, jest (`--runInBand`) and `next build` one at a time, one repo at a time: parallel runs ran this PC out of memory. If a build still runs out of memory alone, write it in verify.md as not verified so the merge decision names it; do not count a later deploy build as a pre-merge check. If the repo profile defines a reusable app/UI verification checklist (launch, core flows/viewports, evidence, cleanup), run it against the real app rather than stopping at unit tests.
   A change under a test directory (shared helpers, fixtures, runner config) or to `.gitignore` runs the full test suite, not only the edited tests. Check a guard/lint test with a parser, or with a fixture for each form it claims to catch.
2. A failure caused by this change: go back to stage 20 with the failing output (first 30 lines are enough).
3. A failure that also exists on the base branch: do not fix it. Confirm it against the "Known failures" list in the repo profile or by checking the base branch, then record it in `runs/<id>/verify.md` as pre-existing.
   When reproducing a baseline failure, verify that the code loaded at runtime comes from the baseline checkout.
   For a load-order or race fix, prove it with a stub that forces the failing order on the base and fixed code; swapping files in a browser by request interception shifts timing, so it shows only "no regression".
   For a defense against a spoofed or shadowed component (module, binary, file), the test uses the real target's name (same name, higher version), not a renamed fake: a renamed fake passed while the real attack still worked.
4. Only if the project's repo profile requires Docker or an external service and it is unavailable: stop and ask the human. Do not skip required checks or mark them passed. Skip container/service steps for projects that do not use them.
5. After 3 failed rounds on the same problem, stop and ask the human.
6. Write `runs/<id>/verify.md`: each command, pass/fail, and pre-existing failures. For a test that failed under CPU load, add the load value at the start of the run (`/api/load`, see "Heavy commands" in worker.md).
   For a lookup or investigation result, check that `report.md` names the base commit it read (`origin/<branch>` and short hash). If it does not, write a warning in verify.md and add the base commit before you report.
   A risk you would record as "not verified, check after merge" must be checked now if it needs no cloud account or deployed service (e.g. the real CLI on a scratch config, or a test stub that reproduces the real output format); defer only what truly needs the deployed system.
7. Set `status: verified` and continue to stage 40.
