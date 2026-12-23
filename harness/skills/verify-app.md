# Reusable App Verification

Use when building or modifying a user-facing app, server, or CLI where compilation/unit tests alone are not enough.
Goal: give agents repeatable "hands and eyes" on the real artifact.

## Steps

1. **Check for an existing verify script/checklist** in `harness/repos/<repo>.md` or the project root (`verify-app.*`, `FEATURE-MAP.md`). Run it first instead of inventing a one-off script.
2. **Verify the real artifact end-to-end**:
   - **Launch**: Start on an isolated port/temp data dir (never mutate live user data).
   - **Health**: Confirm startup and core API/status responses.
   - **Interact**: Exercise the actual user flow (for UI: real browser via Aside at desktop + narrow viewport, keyboard/multiline/empty/error states). Aside REPL `fs` writes only inside its session folder, so print screenshots as base64 and decode locally; zero-size popper wrappers never become visible, so wait for inner content with state attached.
   - **Stand-ins**: A mock page hides layout and scroll bugs when its spacing differs from the real page. Not reproducing there does not rule out a cause; run the real page with a mock API first.
   - **Evidence**: Record exact observed before/after results, not assumptions. An empty console or error log counts only if the same check shows the failure on the base code; browser tools can miss errors inside an iframe.
   - **Cleanup**: Stop temporary processes and remove temp files/ports.
3. **Grow the reusable check**: When a real bug escapes unit tests, add that scenario to the project's reusable verification script or checklist so future workers catch it automatically.
