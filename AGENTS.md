# Agent Notes

Read `README.md` first, then `docs/design.md`. Read `docs/research.md` before
parsing a source format.

This repo syncs agent conversations across Macs through iCloud Drive and
searches them with a local SQLite index.

- Use `pnpm` for project commands.
- The mirror in iCloud holds immutable segments. Never rewrite or delete a
  segment; a rewritten source file gets a new generation instead.
- The index is derived. Change the schema in `src/index/schema.ts` and bump
  `INDEX_VERSION`; it is rebuilt from the mirror.
- Conversations can contain production data and secrets. Redaction happens in
  the exporter, before anything reaches the mirror; keep it that way and add
  tests for any new rule.
- Never write the index or any SQLite file into iCloud Drive.
