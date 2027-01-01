# Docs

Update living docs in place as Garden changes.

- `architecture.md` — living. Where code goes: the layering, the dependency rules between layers, and the state projection at the centre of the server. Read before adding or moving code.
- `testing.md` — living, current testing approach and tooling.
- `2026-11-16-claude-instance-migration.md` — living cutover and rollback procedure for existing Claude installs.

## Local design work

For a straightforward change, write the GitHub issue directly. If the design needs discussion, sketch it in `docs/specs/YYYY-MM-DD-<slug>.md`. Once agreed, capture the outcome, constraints and acceptance criteria in the issues. Split independently shippable work into children of a delivery epic.

Specs can help during implementation, but someone picking up a ticket in another checkout should have enough context to work without one. Both `docs/specs/` and `docs/plans/` (implementation notes) are local and gitignored.
