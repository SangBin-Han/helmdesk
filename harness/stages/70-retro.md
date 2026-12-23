# Stage 70 — Retro

Entry status: `merged` or `closed`. Exit status: `done`. Run in a fresh session. Read only `runs/<id>/summary.md`, `runs/<id>/metrics.json`, `runs/<id>/lead-*.md` (lead results often arrive after summary.md says "pending"), and the harness files you intend to change. Do not read the worker transcript.
For `merged`, first confirm the merge commit is on the remote base (`git merge-base --is-ancestor <hash> origin/<base>` after a fetch); if not, stop and report: a task can be recorded done with a commit that never existed. If summary.md still says `pr_open`, read the PR with `gh pr view`: a batch merge worker may have merged it without updating that file.

## summary.md format (written in stage 50, appended in stage 60)

```
# <id> <title>
Outcome: merged | closed
## What was asked        (3 lines max)
## What was built        (3 lines max)
## Human interventions   (each: stage, what the human said, why it was needed)
## Rework                (each: stage that sent it back, cause)
## Feedback              (CI, bot, human review: item → action)
## Close reason          (closed PRs only, the human's words)
## Surprises             (wrong assumptions, repo traps, time sinks)
```

## Steps

1. For each intervention, rework, feedback item, and surprise ask: would a rule have prevented it? Would it happen again on another task?
2. Change the harness only for things that would recur. Prefer code-level enforcement (a regression test, lint rule, or script check) over prose rules when possible:
   - Repo-specific fact, reusable verification checklist, or trap → `harness/repos/<repo>.md` (untracked, no git history: copy the file to `runs/<id>/scratch/backup/` first and diff it after the edit)
   - Process problem → the one stage file where it would have been caught
   - A rule that caused wasted work or is already handled by the model/tests → delete or shorten it
3. Prefer deleting and simplifying over adding; whenever you add a prose rule, check for an obsolete or redundant rule to remove or trim. Keep each stage file under 40 lines. Rules are in English, one line each, with the reason only when it is not obvious. No task history, no secrets.
   Before adding a rule, grep the harness for a rule it contradicts or repeats; a contradiction goes to a PM decision, not into the PR.
4. Never edit files in the target repo or shared team settings from the retro. If a team rule should change, write the proposal in the report instead.
5. Commit the harness change in the ai-team repo: `retro: <what changed>`, or `retro(<id>): ...` only for a task of the ai-team repo itself. One commit per retro, so it can be reverted. The repo is public: the branch name, message and diff hold no task id of another project and no company, customer or personal data; `retro.md` links the task to the commit hash.
6. Append one line to `runs/metrics.csv`: id, repo, type, outcome, start_tokens, end_tokens, interventions, rework_count, model, date.
7. Remove the worktree and local branch if the PR was merged: `node "<ai-team-root>/platform/remove-worktree.js" <worktree>` (never plain `git worktree remove` or `rm -rf`: they follow a linked `node_modules` into the main checkout), then `git branch -d`. Leave them if the PR was closed and ask the human.
8. Write `runs/<id>/retro.md` in Korean: what changed in the harness and why, in 5 lines or fewer. Then finish with `worker_done`.
