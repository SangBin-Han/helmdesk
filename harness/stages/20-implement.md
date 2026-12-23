# Stage 20 — Implement

Entry status: `planned`, or a return from stage 30/40/60. Exit status: `implemented`.

1. First entry only: create the worktree and branch as described in `harness/repos/<repo>.md`. Write `branch` and `worktree` into the task file. Never work in the main checkout.
2. Implement exactly what `runs/<id>/plan.md` says. If the plan turns out wrong, stop and ask; do not widen scope silently.
3. Write the tests listed in the plan together with the code. A regression test must fail on the old code: run it once with the fix reverted, after committing the fix (`git checkout -- <file>` discards uncommitted edits).
4. Commit after each working step, in the repo's commit format: a session that ends (expired login, out of memory) loses uncommitted worktree changes. Stage files by name; never `git add -A`. Never use `--no-verify`.
5. On a return from a later stage: fix only the reported items, then add 1 to `rework_count` in `metrics.json`.
6. Never write secrets or real env values into code, commits, logs, or run files.
   In `rm`, use a literal path or `"${VAR:?}"`; a bare variable path stops at a permission prompt.
   Edit files with Edit/Write, not Python `write_text` or `sed -i`: on Windows they change line endings, and `sed` patterns miss CRLF lines.
7. Set `status: implemented` and continue to stage 30.
