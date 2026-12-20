---
paths:
  - "src/db/migrations/**"
---

# Rule: Table design

`item_search` is a read model owned by this service: rebuildable from Signals' item events, one writer (the ingestion worker), and it records the source version. Changes to it follow the shared table standard for every Blue Dots DPG: [https://github.com/Blue-Dots-Economy/signals-dpg/blob/feature/docs/standards/table-standard.md](https://github.com/Blue-Dots-Economy/signals-dpg/blob/feature/docs/standards/table-standard.md).

- **Sign-off gate:** a PR that touches `src/db/migrations/` fills the `## Table change` section of the PR description (an ER diagram and the data-model note) and needs a code-owner approval. The `table-change-gate` workflow fails the PR without it; write `No table change: <reason>` when no table actually changes.
- Raw SQL, so the standard's rules are checked in review, not by a schema script.
