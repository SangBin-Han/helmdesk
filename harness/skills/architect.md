# Architect (Plan Through Code & Interfaces)

Use for `complex` tasks, cross-component features, or structural refactors.
Goal: settle ownership, interfaces, and minimal scope in concrete terms before writing full implementation code.

## Steps

1. **Consult the Feature Map first** (if the project has `FEATURE-MAP.md` or a repo profile) to locate exact owning files, APIs, and tests without scanning the whole repo.
2. **Design from the caller outward**: Write a short (5–15 line) concrete example of the new API, data schema, or UI interaction before writing prose.
3. **Settle boundaries**:
   - Reuse existing modules and conventions before adding a new file or abstraction.
   - Name owned files, shared contracts, and backward-compatibility constraints (e.g., existing `ledger/` format or `config.json`).
   - Prefer the smallest code change that delivers the full user outcome ("less, higher-quality code").
4. **Skip adversarial plan theater**: Do not spend rounds debating abstract prose plans; validate the interface with a minimal working slice and real tests.
