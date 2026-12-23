# Stage 10 — Plan

Entry status: `todo`. Exit status: `planned` (after any required approval).

1. Create `runs/<id>/metrics.json` from the template in SKILL.md. Record the session's current context tokens as `start_tokens` (use the session usage tool if one exists; otherwise write `null`).
2. Read `tasks/<id>.md` and `harness/repos/<repo>.md`. Do not read other stage files.
3. If any `depends_on` task is not `done`, stop and report which one blocks.
4. Explore only the code the task touches. Follow the target repo's own rules (`AGENTS.md`, `.claude/rules/`).
   - Confirm the base branch with `gh repo view --json defaultBranchRef` and the targets of recent merged PRs; a repo profile can be stale.
   - Before raising a decision on what code does, follow the imported function to its endpoint; a variable name can point to an unused path.
   - For an API change, find its clients (web, app) by searching for the API host in their env files, not by repo name.
   - For "the same defect in every repo", build the repo list from an org-wide code search on the data or key name the defect exposes (`gh search code --owner <org> <key> --limit 1000`), not from a method name, a tracker status or an earlier task's list. Mark every hit fixed, affected or excluded (with the reason) in the report. The search reads only default branches, so check what is deployed separately.
   - When porting a change from another repo, first table each item: exists here or not, with the code location as evidence. Drop the items that do not exist.
5. Doubt the requirement first: if a criterion is unclear, contradictory, or unnecessary, list it as a question instead of guessing.
   - If the change needs a value or account the repo does not have yet (provider app id, secret, console access), name who supplies it and ask in the plan decision whether they actually have it: approving a plan does not prove the value exists.
6. For authorized routine work, write only the change and acceptance check in `runs/<id>/plan.md`, or reference the existing spec there. For complex or hard-to-reverse work, cover:
   - Files to change and why (one line each)
   - DB changes (entity, migration) or "none"
   - Tests to add, mapped to each acceptance criterion
   - Risks and anything out of scope
   - Open questions
7. Pause for plan review only for complex or hard-to-reverse work or an explicit requirement. Respect all separate human, safety and project gates. If no approval is required or the scope is already approved, continue in this session.
8. When cleared, record changes to the plan and continue to stage 20. Skipping a plan decision grants no permission to publish, push, open a PR or deploy.
