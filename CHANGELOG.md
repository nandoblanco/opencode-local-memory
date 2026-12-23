# Changelog

## 2.0.1 (2026-12-22)

- Wait for asynchronous session-tab registration before reopening a hidden panel, cancel stale recovery, and bound retries with a user-facing error.

- Register a missing session tab without requesting focus and reopen the selected panel when Desktop 2.4.6 cannot open the side region through `review.toggle`.

- Worked around Desktop 2.4.6 preview sessions (where host `ctx.layout.open`/`toggle` leaves `#review-panel` hidden) by invoking `review.toggle` when `#review-panel` is `aria-hidden="true"` and closing via `ctx.layout.close` when toggling an already-visible preview panel (`gui.tsx`, `dist/gui-experimental.cjs`).

- Legacy GUI compatibility is verified through OpenCode Desktop 2.4.6. Desktop 2.6.0 and later require the `plugin.toml` Psychoscript GUI contract; the server and TUI entrypoints remain separate.

## 2.0.0 (2026-12-02)

- Breaking: `storeMemoryFact` rejects unsafe IDs instead of silently sanitizing them, and rejects invalid or ambiguous replacements. Callers must supply valid IDs and known, distinct supersedes targets.

- Validate topic writes before mutation, refuse ambiguous IDs and invalid replacements, and reuse exact same-scope facts without creating duplicates.
- Route imported facts through the same serialized commit path as CLI, RPC, agent tools, and exported storage. Stage embeddings before replacing originals and roll back source writes on commit errors.
- Return advisory overlap and mutable-configuration warnings without automatically merging or deleting similar facts. Instruction source paths are configurable and contain no user-specific defaults.
- Add read-only `audit` CLI and post-edit tool-hook integrity warnings, with regression tests for rejection, concurrency, embedding failure, rollback, import deduplication, and RPC/agent warning delivery.

## 1.3.3 (2026-11-26)

- Refreshed `assets/screenshot.png` (OpenCode Desktop) and added `assets/screenshot-tui.png` (OpenCode TUI), embedding both side by side with full-size links and a Playwright capture note in `README.md`, and packaging `assets/screenshot-tui.png` in `package.json` `"files"`.

## 1.3.2 (2026-11-26)

- Updated `installPlugin` (`index.js`) to write only to `opencode.jsonc` using OpenCode V2 object syntax (`{ "package", "options" }`) instead of duplicating entries into `cli.json` or emitting V1 tuple syntax, and standardized `README.md` to lead with `opencode plugin add`.

## 1.3.1 (2026-11-26)

- Replaced hardcoded workspace/client folder names in `index.js` with generic umbrella directory defaults plus configurable `umbrellaDirs` / `OPENCODE_MEMORY_UMBRELLA_DIRS`.

- Desktop panel now uses a container query: list and detail sit side by side at 640px and wider, and below that the list fills the panel and a row opens the detail with a `Back` button (Escape returns to the list) (`gui.tsx`, `gui.css`).
- Replaced the four large metadata cards in the Desktop detail view with a single meta line (type, topic, project scope, core status); detail actions wrap onto their own row under the title.
- Desktop and TUI list rows hide the topic label when the entry id already starts with the topic name.
- TUI `/memory` header no longer collides with the memory folder path, the filter placeholder is shorter, and the count line no longer shows the `0 tokens` label (`tui.ts`).
- TUI `/memory` wrapped filter pills no longer leave a blank row, and pane headers stay on one line with truncating meta.
- `package-lock.json` root version synced to the package version.
- Desktop dialog (`Ctrl+Shift+M` with no session) now fills its height instead of leaving an empty band at the bottom (`gui.css`).
- Desktop arrow-key navigation scrolls the selected row into view (`gui.tsx`).
- TUI `/memory` rows with a query show only the score on the right so ids are no longer truncated (`tui.ts`).

## 1.3.0 (2026-11-17)

- Removed the trailing keyboard shortcut badge (`Ctrl+Shift+M`) from the left sidebar `vertical-tabs-memories` button and added `whitespace-nowrap` so sidebar button labels do not wrap (`gui.tsx`).
- Kept the `<local-memory-plugin>` system block constant per session in the `context` hook to preserve prompt cache hits across turns.
- Added `maintainMemory()` (`npx @nandoblanco/opencode-local-memory maintain` / `clean`, `--prune-imported`) and automatic 24-hour background maintenance via `.last-maintain` to deduplicate topic facts and prune auto-compaction stub files.
- Required an explicit compaction summary (`>= 40` chars) before writing compaction checkpoints and capped auto-recalled `session:` entries at 2 per turn.

## 1.2.0 (2026-11-12)

- Added OpenCode Desktop Memory Manager (`gui.tsx`, `gui.css`, `dist/gui-experimental.cjs`, and `MemoryRpc` in `rpc.js`) with a persistent side panel (`Ctrl+Shift+M` to open/focus, `Ctrl+Alt+M` to toggle), fallback dialog when no session is active, query and project filters, inline fact creation/editing, core pinning (`core: true`), entry deletion, rule/session import, and index resync.
- Added interactive fact creation, editing, core pin/unpin, and deletion confirmation inside the `/memory` TUI modal (`tui.ts`).
- Pinned patched `glob` and `minimatch` versions in development dependency overrides (`package.json`).

## 1.1.1 (2026-10-28)

- Refined the `/memory` OpenTUI modal layout (`tui.ts`) with a bordered filter bar and split-pane preview cards.

## 1.1.0 (2026-10-27)

- Added zero-token rule and history importer (`importRulesAndSessions` in `index.js`, `/memory-import`, `Ctrl+B` in `/memory`, and `npx @nandoblanco/opencode-local-memory import`) to import `AGENTS.md` / `CLAUDE.md` rules into `topics/*.md` and compacted session summaries from `opencode.db` into `sessions/*.md`.
- Added `memory_delete` agent tool, `/memory-delete` slash command, and `supersedes` replacement pruning on `memory_store`.
- Added `project` scoping (`global` vs. project-specific memories with umbrella-root detection) and `core: true` pinned invariants injected on every turn.
- Upgraded hybrid search (`searchMemories`) to combine 384-dimensional `Xenova/all-MiniLM-L6-v2` cosine similarity with field-weighted Okapi BM25 scoring.

## 1.0.1 (2026-10-26)

- Scoped npm package as `@nandoblanco/opencode-local-memory` with public `publishConfig` and normalized `bin` and `repository` fields.
- Hardened tag and entry ID sanitization, ONNX runtime lifecycle cleanup, concurrent `syncVectors` serialization, and comment-preserving JSONC config installation (`installPlugin`).

## 1.0.0 (2026-10-25)

- Initial release of `opencode-local-memory` for OpenCode.
- Added local markdown memory storage (`topics/*.md` and `sessions/*.md`), CPU vector indexing (`vectors.json` via `@huggingface/transformers`), automatic per-turn recall (`context` hook), session compaction checkpoints (`compaction` hook), agent tools (`memory_search`, `memory_store`, `memory_checkpoint`), and the zero-token `/memory` TUI browser (`tui.ts`).
