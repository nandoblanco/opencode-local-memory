# opencode-local-memory

**Local-first, automatic persistent memory plugin for OpenCode**: recalls relevant facts and session summaries on every turn, stores decisions and preferences as local markdown with CPU embeddings, checkpoints session compactions, and provides a zero-token Memory Manager in the TUI and OpenCode Desktop.

| OpenCode Desktop | OpenCode TUI |
| :---: | :---: |
| [![opencode-local-memory Desktop preview](./assets/screenshot.png)](./assets/screenshot.png) | [![opencode-local-memory TUI preview](./assets/screenshot-tui.png)](./assets/screenshot-tui.png) |
| [View full size](./assets/screenshot.png) | [View full size](./assets/screenshot-tui.png) |

*Note: Previews were rendered in headless Chromium via Playwright from the plugin's actual Desktop (`dist/gui-experimental.cjs`) and TUI (`tui.ts`) UI code using synthetic fixture data and a simulated host frame, rather than captured from a live OpenCode window or terminal.*

> **Compatibility notice:** The legacy Electron GUI bundle is verified with OpenCode Desktop 2.4.1 through 2.4.6. OpenCode Desktop 2.6.0 and later require the `plugin.toml` Psychoscript GUI contract and do not load this legacy `.cjs` GUI bundle. The server and TUI entrypoints remain available independently.

## Upgrading to 2.0

IDs must contain only letters, numbers, underscores, and hyphens, beginning with a letter or number. Version 2 rejects unsafe IDs instead of silently sanitizing them. Supply the stored valid ID explicitly when updating a fact. `supersedes` targets must exist, be distinct, and exclude the replacement's own ID. Empty facts and ambiguous duplicate IDs are rejected without replacing originals. Audit externally edited memory with `npx @nandoblanco/opencode-local-memory audit --dir <memory-directory>` before writing again.

## OpenCode Desktop Support

**Now available in OpenCode Desktop as well as the TUI.** The persistent Memory side panel (side-by-side at 640px and wider, or list-to-detail with a `Back` button in narrow panels) lets you search stored memories, add and edit facts, pin or unpin core memories, delete entries, import history, and resync the index without a model turn. Press `Ctrl+Shift+M` to open or focus the panel, or `Ctrl+Alt+M` to toggle it. When no session is active, the manager opens in a fallback dialog.

One global OpenCode V2 plugin entry loads the server, TUI, and Desktop integration together. Both interfaces use the same local memory files and index; see [Installation](#installation) for setup.

## Background

This plugin started as a folder of markdown files and CLI scripts wired together through instructions in `AGENTS.md`. That setup worked on one machine, but every new environment needed the same prompt rules, and searching memory from the chat meant spending model tokens on a script call.

`opencode-local-memory` packages that workflow into a self-contained OpenCode plugin:

1. **Human-readable markdown is the source of truth**: Atomic facts live in `topics/*.md` and session summaries live in `sessions/*.md`. You can read, edit, or back them up like any ordinary text files.
2. **Local CPU embeddings (`vectors.json`)**: Uses `@huggingface/transformers` (`Xenova/all-MiniLM-L6-v2`) inside the OpenCode process to embed and search entries on CPU without external servers or API keys.
3. **Self-contained lifecycle hooks**: The plugin's `context` hook recalls relevant memories for each prompt and injects the storage and recall rules directly into `<local-memory-plugin>`, so you do not need custom `AGENTS.md` instructions.
4. **Zero-token TUI search & store**: Browse, filter, and add memories directly inside OpenCode via `/memory` and `/memory-add` without making an LLM request.

## Features

| Feature | Details |
| :--- | :--- |
| Local-first, zero-token TUI & CPU embeddings | Runs 384-dimensional `Xenova/all-MiniLM-L6-v2` embeddings locally on CPU and provides a zero-token `/memory` TUI browser with no cloud API keys or external servers |
| Human-readable markdown source of truth | Stores atomic facts in `topics/*.md` and session checkpoints in `sessions/*.md` so every memory stays plain, editable markdown |
| Automatic per-turn recall (`context` hook) | Before each model call, injects `core: true` pinned invariants and runs hybrid semantic + field-weighted Okapi BM25 search (`vectors.json`, with `project` scoping and umbrella-root detection) against the user's prompt |
| Atomic fact storage & lifecycle (`memory_store`, `memory_delete`, `/memory-add`, `/memory-delete`) | Appends or updates blocks in `topics/<topic>.md`, auto-increments sequential IDs (`<prefix>-<nnn>`), prunes `supersedes` IDs, registers new topic files in `memory.md`, and writes `vectors.json` atomically |
| Write integrity and advisory checks (`integrity.js`) | Validates replacements before mutation, reuses exact same-scope facts, serializes topic writes, warns about overlap and mutable settings, and provides a read-only `audit` CLI. Similarity warnings never merge or delete facts automatically. |
| Automatic session checkpoints (`compaction` hook) | Captures distilled session summaries (`sessions/YYYY-MM-DD_<slug>-<NN>.md`) automatically on session compaction or via `memory_checkpoint` and indexes them into `vectors.json` |
| Interactive `/memory` TUI modal | Wide (`80%` default, configurable via `dialogWidth`) split-pane browser with colored filter pills (`^t` type, `^g` topic, `^r` mode, `^b` import, `^l` resync), instant 0ms lexical filtering refined by local vector similarity, and full session markdown preview |
| Zero-token history & rule import (`/memory-import`) | Imports existing `AGENTS.md` / `CLAUDE.md` rules into `topics/*.md` and compacted session summaries from `opencode.db` into `sessions/*.md` idempotently via `/memory-import`, `^b` inside `/memory`, or `npx @nandoblanco/opencode-local-memory import` |
| Automatic first-run bootstrap | On a blank install, automatically creates `~/.config/opencode/memory` (or `$XDG_CONFIG_HOME/opencode/memory`) with `memory.md`, starter `topics/{preferences,decisions,environment,agent-behavior}.md`, and `sessions/README.md` |
| Interactive fact management | Add and edit topic facts, pin or unpin core entries, and confirm deletion inside the TUI Manager; session checkpoint editing is read-only |
| OpenCode Desktop Manager | Persistent Memory side panel, query and project filters, fact editor, pin/unpin, delete, import, and resync through `MemoryRpc`; opens a fallback dialog when no session is active |

## Installation

### Option 1: OpenCode Plugin CLI (Recommended)

Install with OpenCode's native plugin CLI. OpenCode downloads the package from npm (or GitHub) into its own cache automatically and adds one entry to `~/.config/opencode/opencode.jsonc` that loads the server hooks, agent tools, `/memory` TUI popup, and Desktop panel together (and scaffolds `~/.config/opencode/memory` automatically on first run):

```sh
opencode plugin add @nandoblanco/opencode-local-memory
# Auto-update on startup and every 24 hours:
opencode plugin add @nandoblanco/opencode-local-memory@latest
# Or install directly from GitHub:
opencode plugin add github:nandoblanco/opencode-local-memory
```

### Option 2: Manual Configuration

Add `@nandoblanco/opencode-local-memory` to `"plugins"` in the global `~/.config/opencode/opencode.jsonc` (or project `./opencode.jsonc` / `./.opencode/opencode.jsonc`). OpenCode fetches the npm package automatically and loads its server, TUI, and Desktop parts from this single entry (no manual `npm install` or separate `cli.json` entry is required):

```jsonc
{
	"plugins": [
		{
			"package": "@nandoblanco/opencode-local-memory",
			"options": {
				"directory": "~/.config/opencode/memory",
				"minScore": 0.38,
				"topK": 6,
				"dialogWidth": "80%"
			}
		}
	]
}
```

### Option 3: Built-in CLI Helper (`npx`)

Run the package CLI once via `npx` to register the plugin in `~/.config/opencode/opencode.jsonc`, scaffold a custom memory folder, optionally import existing `AGENTS.md` / `opencode.db` data, and pre-warm `vectors.json`:

```sh
npx @nandoblanco/opencode-local-memory install
# Or specify a custom memory folder:
npx @nandoblanco/opencode-local-memory install --dir ~/my-memory
```

### Option 4: From a Local Directory

For development, use Node.js 26.4 or newer to meet the OpenTUI dependency's declared minimum. Clone this repository, run `npm ci` and `npm run build:gui`, then reference the package directory in `opencode.jsonc` (or place the directory inside `~/.config/opencode/plugins/` or `.opencode/plugins/`). The root `overrides` pin patched `glob` and `minimatch` versions for this repository's development dependencies; they do not alter the OpenCode host application's dependencies:

```json
{
	"plugins": ["file:///path/to/opencode-local-memory"]
}
```

## Usage

### Automatic Agent Memory (Server Tools & Hooks)

Once enabled, the plugin manages memory automatically during normal coding sessions:

- **Automatic Storage & Lifecycle (`memory_store` & `memory_delete`)**: When you state a preference or coding convention, make an architectural decision, uncover a non-obvious environment fact, or correct the agent, the model calls `memory_store` before finishing its turn. When replacing or removing outdated facts, it updates entries in place via `id`, prunes superseded entries via `supersedes`, or calls `memory_delete`.
- **Automatic Recall (`context` hook + `memory_search`)**: The `context` hook injects pinned `core: true` memories and relevant prompt matches (scoped to the active project or `global`, with automatic nested-project detection from umbrella roots) before each turn. For broader lookups, the model calls `memory_search` (`hybrid`, `semantic`, or `grep`).
- **Automatic Checkpoints (`compaction` hook + `memory_checkpoint`)**: The plugin writes numbered session summaries to `sessions/YYYY-MM-DD_<slug>-<NN>.md` and indexes them into `vectors.json`.

### Zero-Token TUI Commands

1. **Interactive `/memory` popup**: Run `/memory` (or `/memory <query>`) or press `Ctrl+P` and select `Search local memory (0 tokens)...`.
2. **Direct zero-token storage (`/memory-add`)**: Run `/memory-add <topic> | <tags> | <fact>` to append a fact and embed it into `vectors.json` immediately without invoking the AI:
   ```text
   /memory-add preferences | css, layout | Always verify layout changes with Playwright before reporting completion.
   ```
3. **Direct zero-token deletion (`/memory-delete`)**: Run `/memory-delete <id>` (supports comma-separated IDs) to remove outdated entries from their markdown source files and `vectors.json` immediately:
   ```text
   /memory-delete env-007, dec-002
   ```
4. **Import existing history (`/memory-import`)**: Run `/memory-import [limit]` (or press `^b` inside `/memory`) to import existing `AGENTS.md` / `CLAUDE.md` rules and past compacted session summaries from `opencode.db` without duplicating existing entries.
5. **Custom keybind**: Bind `local.memory.search` in `~/.config/opencode/cli.json`:
   ```json
   {
   	"keybinds": {
   		"local.memory.search": "ctrl+m"
   	}
   }
   ```

### OpenCode Desktop

Run `/memory [query]` or press `Ctrl+Shift+M` (`Cmd+Shift+M` on macOS) to open and focus the persistent Memory side panel. `Ctrl+Alt+M` (`Cmd+Option+M`) toggles the panel. Without an active session, these commands open a dialog instead. Titlebar and vertical-tab shortcuts also open the Manager.

The Desktop commands `/memory-add`, `/memory-delete`, and `/memory-import` call the server RPC methods without a model turn. `/memory-add` without pipe-separated arguments opens the fact editor. Desktop shortcuts are separate from the TUI keybindings below.

## TUI Query Syntax (`/memory`)

Type filters inline in the search bar or toggle them with clickable filter pills and keyboard shortcuts.

| Syntax | Description | Example |
| :--- | :--- | :--- |
| `term1 term2` | Hybrid semantic (`Xenova/all-MiniLM-L6-v2`) + lexical search | `storefront grid cards` |
| `/pattern/i` or `re:pattern` | Regular expression match across ID, tags, fact, and file path | `/dec-01[0-9]/i` |
| `type:topics` / `type:sessions` / `type:all` | Filter to atomic topic facts (`topics/*.md`) or session checkpoints (`sessions/*.md`) (`type:facts`, `in:topics`, `in:sessions` also work) | `type:sessions plugin` |
| `topic:<slug>` | Filter to a specific topic file (`topics/<slug>.md`) | `topic:decisions self-contained` |
| `project:<slug>` | Filter to a specific project scope (`global`, `cms/<client>`, `git/<repo>`, or repo name) | `project:acme calendar` |
| `core:true` or `is:core` | Filter to pinned core memories (`core: true`) | `is:core` |

## Keyboard Shortcuts (`/memory`)

| Key | Action |
| :--- | :--- |
| `Enter` | Copy the selected memory entry (`[id] (file): fact`) to the clipboard and close the popup |
| `Up` / `Down` or `Ctrl+K` / `Ctrl+J` | Move selection up or down (`j`/`k` also work when the Results List pane is focused) |
| `PageUp` / `PageDown` or `Ctrl+U` / `Ctrl+F` | Jump 6 items up/down (or scroll the right Preview pane by 8 lines when focused) |
| `Tab` / `Shift+Tab` | Switch focus between Search Input, Results List, and Preview Pane |
| `Ctrl+T` | Cycle entry type filter pill (`all` -> `topics` -> `sessions`) |
| `Ctrl+G` | Cycle topic file filter pill (`all` -> `decisions` -> `preferences` -> `environment` -> ...) |
| `Ctrl+R` | Cycle search mode pill (`hybrid` -> `keyword` -> `regex`) |
| `Ctrl+B` | Import existing `AGENTS.md` / `CLAUDE.md` rules and compacted `opencode.db` sessions |
| `Ctrl+L` | Force resync markdown files (`topics/*.md` + `sessions/*.md`) into `vectors.json` |
| `Ctrl+N` / `Ctrl+E` | Add a fact / edit the selected topic fact |
| `Ctrl+P` | Pin or unpin the selected topic fact as core |
| `Ctrl+D` | Request deletion; press again or press `Enter` to confirm |
| `Ctrl+S` / `Enter` *(in editor)* | Save the fact; `Tab` cycles fields and `Space` toggles the core field |
| `Esc` | Close popup |

## How It Works (Architecture & Internals)

### 1. Memory Directory Resolution & First-Run Bootstrap (`resolveMemoryDir` & `ensureMemoryLayout`)

When the plugin initializes, `resolveMemoryDir()` selects the active memory directory in this order:

1. Explicit `directory` option in `opencode.jsonc` / `cli.json` (supports `~` expansion)
2. `OPENCODE_MEMORY_DIR` environment variable
3. Parent directory of `index.js` if both `memory.md` and `topics/` already exist there
4. `$XDG_CONFIG_HOME/opencode/memory` or `~/.config/opencode/memory` (default)

On startup and before any write or sync operation, `ensureMemoryLayout(rootDir)` checks the target directory. If `memory.md`, `topics/`, or `sessions/` are missing, it creates the directory tree, writes `memory.md` and `sessions/README.md`, and initializes four starter topic files (`preferences.md`, `decisions.md`, `environment.md`, `agent-behavior.md`). No pre-existing files are overwritten.

### 2. Per-Turn System Prompt Injection (`context` Hook)

Before each model turn, the server plugin's `ctx.session.hook("context")` handler inspects the conversation and appends a `<local-memory-plugin>` block to `event.system`:

1. **Dynamic topic discovery**: Scans `topics/*.md` via `getTopicSlugs()` and lists every available topic slug, instructing the model that passing any new slug to `memory_store` will create a new topic file automatically.
2. **Automatic storage triggers**: Instructs the model to call `memory_store` in the same turn whenever:
   - The user states a preference, convention, or workflow rule
   - An architectural, workflow, or design decision is made
   - A non-obvious environment, path, port, or tooling fact is discovered
   - A recurring pattern emerges
   - The user corrects the model or repeats an instruction
3. **Global vs. project scope & pinned core memories (`normalizeProjectScope` & `getCoreMemories`)**: Directs cross-project facts to `project: "global"` (default) and project-specific facts to nested scopes (`cms/<client>`, `git/<repo>`, or repo name). When launched from an umbrella workspace root, `detectProjectsFromText()` detects referenced project names in the prompt (or falls back across nested scopes), and `getCoreMemories()` pins `core: true` invariants on every turn.
4. **Per-prompt auto-recall**: Extracts the latest user message (`extractLastUserText`), runs a hybrid semantic + BM25 lexical search against `vectors.json` when the prompt is at least 5 characters long, filters hits with `score >= minScore` (default `0.38`, top `topK = 6`), and injects matching facts directly into `<local-memory-plugin>`.

### 3. How Topic Files & IDs Are Created (`memory_store`, `storeMemoryFact` & `deleteMemoryEntry`)

When a storage trigger fires (or when you run `/memory-add` or `npx @nandoblanco/opencode-local-memory store`), `storeMemoryFact(rootDir, input)` executes an atomic write-and-embed pipeline:

1. **Choosing an existing vs. new topic**: The model checks the injected `Available topics` list. If the fact matches an existing category (`preferences`, `decisions`, `environment`, `agent-behavior`), it passes that slug. If the fact belongs to a new domain (for example, `tools`, `sql`, or `frontend-css-patterns`), it passes a new kebab-case slug.
2. **Validated topic file creation**: Requires a topic slug containing letters, numbers, hyphens, or underscores. If `topics/<slug>.md` does not exist yet, the plugin creates it with a `# <Slug>` heading and appends its pointer to `memory.md` as part of the staged commit.
3. **Sequential ID generation & lifecycle (`nextTopicId` & `deleteMemoryEntry`)**: Scans existing `- id: <prefix>-<nnn>` blocks in `topics/<slug>.md`, preserves the file's prefix convention (for example, `dec-016` increments to `dec-017`, while a new `tools.md` file starts at `tools-001`), and formats the new YAML-style entry block with today's `YYYY-MM-DD` date. Passing an existing `id` updates that block in place, and passing `supersedes` (or calling `deleteMemoryEntry`) removes outdated IDs from their markdown source files automatically.
4. **Immediate vector indexing**: Embeds `fact + " " + tags` into a 384-dimensional vector before replacing originals, then commits the topic/index/vector changes. Caught commit errors roll back earlier file writes. This is not a crash-proof, multi-file database transaction.

#### Write integrity and advisory checks

All topic storage routes, including imports, use shared validation. Empty facts, unsafe IDs, ambiguous existing IDs, unknown supersedes targets, repeated targets, and self-supersedes are rejected. IDs are no longer silently sanitized. Passing an existing valid ID still explicitly updates it. Exact facts, ignoring case and repeated whitespace, reuse an existing entry only within the same normalized project scope. A replacement that duplicates another entry is rejected rather than deleting either original.

Writes and vector syncs are serialized per memory directory. A temporary `.write-lock` prevents overlapping processes from writing simultaneously; another process receives a busy error rather than waiting or stealing the lock. After an interrupted process, inspect the writer before manually clearing a stale lock. This protects participating plugin operations, not arbitrary filesystem writes.

Store results include `duplicate` and `warnings`. Warnings identify possible lexical overlap with discovered instruction lines, high semantic similarity with indexed memories, and some mutable-configuration claims. They suggest reviewing keep/update/relocate/skip. They never automatically edit rules, merge similar facts, or authorize deletion. Similarity is heuristic and does not prove contradiction or duplication. Desktop/TUI callers receive warning metadata through RPC/exported results; the agent tool and JSON CLI return it directly.

`ruleFiles` and `skillDirectories` configure advisory source discovery. Defaults inspect `AGENTS.md` beside the memory directory, current-project ancestors, the conventional OpenCode global rules path, and skills in `~/.agents/skills`, `~/.config/opencode/skills`, and `.opencode/skills`. Custom configured instruction paths are not automatically parsed from JSONC; supply them explicitly. No user-specific paths are built into the package.

Run `npx @nandoblanco/opencode-local-memory audit --dir <memory-directory>` after external edits. It reads topic blocks and vectors, reports duplicate IDs, empty facts, missing/stale/orphan vectors, and exits nonzero on failures without changing files. When the OpenCode tool-hook API is available, completed write/edit/patch/shell tool results also receive integrity warnings. This hook detects memory integrity problems, not every policy conflict, and cannot intercept edits made outside OpenCode. No watcher, scheduled job, or semantic auto-cleaner is installed.

### 4. Session Checkpoints & History Import (`memory_checkpoint`, `compaction` Hook & `importExistingMemory`)

`storeSessionCheckpoint(rootDir, input)` writes session summaries to `sessions/YYYY-MM-DD_<slug>-<NN>.md` in two ways:

1. **Model-initiated (`memory_checkpoint` tool)**: At the end of significant work sessions, the model passes a `slug`, `title`, and structured markdown `summary` (`What was built/fixed/decided`, `Key decisions`, `Problems solved`, `Outcome`).
2. **Automatic compaction (`compaction` hook)**: When OpenCode compacts a conversation (`ctx.session.hook("compaction")`), the plugin derives a 4-word slug from the last active user prompt, writes a numbered checkpoint file, records `.session-state`, and calls `syncVectors()` so the session summary is indexed into `vectors.json`.
3. **Idempotent rule & DB history import (`importExistingMemory`)**: Scans `AGENTS.md` / `CLAUDE.md` files (including `@path` includes) via `parseAgentsMarkdownRules()` and reads OpenCode's SQLite database (`session_v2` / `session_message` and V1 `session` / `message` / `part`) read-only via `importFromOpenCodeDb()`, deduplicating by normalized fact fingerprint and `**Session ID**` so re-running `/memory-import` never duplicates entries.

Checkpoint numbers (`-01`, `-02`, ...) auto-increment per `YYYY-MM-DD_<slug>` prefix so multiple checkpoints on the same day never collide.

### 5. Local Embedding Model, Hybrid Search & Caching (`syncVectors` & `searchMemory`)

`opencode-local-memory` uses `Xenova/all-MiniLM-L6-v2`, a 23 MB sentence-embedding model that converts any sentence into a 384-number vector representing its meaning:

```js
const mod = await import("@huggingface/transformers");
const embed = await mod.pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { device: "cpu", dtype: "q8" });
const out = await embed(text, { pooling: "mean", normalize: true });
const vec = Array.from(out.data); // -> [0.021, -0.084, 0.112, ... 384 numbers]
```

- **Semantic vs. keyword matching**: Exact keyword search (`grep`) only matches shared characters. If you store *"Always run backup.ps1 before editing"* and later ask *"how do we undo changes?"*, keyword search returns nothing because no words overlap. The embedding model places both sentences near each other in 384-dimensional space, so their dot product (`dot(queryVec, entry.vector)`) scores high even with zero shared words.
- **Model installation and local cache**: `@huggingface/transformers` is a regular npm dependency in `package.json` that runs ONNX models on CPU without Python or an external inference server. The pipeline explicitly selects `device: "cpu"` and `dtype: "q8"`, retaining the same model and 384-dimensional vector format. On first use it downloads and caches the quantized model and tokenizer from Hugging Face. Later runs reuse the local cache. Upgrading from `@xenova/transformers` can require a new model download because the library cache location changes; existing `vectors.json` files are preserved.
- **Incremental vector sync (`syncVectors`)**: Parses all `topics/*.md` blocks and `sessions/*.md` summaries (with per-file `mtimeMs` caching in `parsedFileCache`) and compares each entry's `id`, `fact`, `tags`, `project`, and `core` against `vectors.json`. Unchanged entries reuse their cached 384-dimensional vectors and serialized JSON lines; only new or modified entries run through the embedding pipeline.
- **Scoring formula (`searchMemory` & `computeLexicalScore`)**:
   - `semanticScore`: Dot product (cosine similarity on L2-normalized vectors) between the 384-number query vector and each stored entry vector (`0.0` to `1.0`), computed in plain JavaScript in under 2 milliseconds.
   - `lexicalScore`: `+0.35` if the full lowercase query is an exact substring of the entry haystack (`id + tags + fact + file`), or up to `+0.35` using field-weighted Okapi BM25 (`buildCorpusStats` + `computeLexicalScore`) across `id` (`3.0x`), `tags` (`2.5x`), `file` (`1.5x`), and `fact` (`1.0x`) with stopword filtering.
   - Final score: `semanticScore + lexicalScore` in `hybrid` mode (default), `semanticScore` in `semantic` mode, or `lexicalScore` in `grep` mode.
- **In-memory & cross-process caching**:
   - `loadCachedVectors()` caches parsed entries in memory and validates `vectors.json` via `fs.statSync(vecFile).mtimeMs` and resolved path (`cachedRootDir`), automatically reloading if another process or CLI command updates `vectors.json`.
   - `queryVecCache` keeps an in-memory 128-entry FIFO cache of normalized query embeddings to avoid re-embedding repeated prompts.
   - `lastContextKey` caches the generated `<local-memory-plugin>` system block per `(userText, cachedVersion)` pair so duplicate hook invocations within the same turn do zero extra work.

### 6. Interactive OpenTUI `/memory` Modal Architecture (`tui.ts`)

1. **Wide modal layout (`applyDialogWidth` & `dialog.set`)**:
   - Calls `context.ui.dialog.show(...)` followed by `context.ui.dialog.set({ size: "xlarge", centered: true })` so the dialog opens wide without being reset to default width.
   - Inside `onMount` and `ref`, `applyDialogWidth()` walks upward from `rootRef` to the outer `absolute`-positioned dialog container and sets `width: "80%"` (or your configured `dialogWidth`), `maxWidth: "80%"`, and `minWidth: 76`.
2. **Two-phase 0ms lexical + async hybrid search (`runSearch`)**:
   - On every keystroke, `filterEntriesSync()` runs synchronously in 0ms against the in-memory `vectors.json` entries so the results list updates immediately with zero input lag.
   - When `mode` is `"hybrid"` and the query is at least 2 characters long, `runSearch()` then awaits `searchMemory(rootDir, q, "hybrid", 50)` (guarded by a monotonic `searchSeq` counter to discard stale async results) and refines the list with semantic vector similarity scores (`score >= 0.22`).
3. **Split-pane layout & full session markdown preview**:
   - Renders interactive `Pill` components beneath the search bar for `type:<filter>` (`^t`), `topic:<slug>` (`^g`), `mode:<mode>` (`^r`), `import` (`^b`), and `resync` (`^l`).
   - Splits the main body into a 44%-width left results list (entry ID, hybrid score, source file, and 1-line summary) and a 56%-width right preview pane (metadata card, search-term highlighted fact text, and full markdown file content via `readFullSessionMarkdown()` whenever a `sessions/*.md` checkpoint is selected).

### 7. Agent Tools Registered by the Server Plugin

Desktop uses the separately exported `MemoryRpc` contract in `rpc.js` / `rpc.d.ts`. Server setup registers `query`, `store`, `remove`, `sync`, `importMemory`, and `getSessionMarkdown`; these are RPC methods, not additional LLM tools. `readSessionMarkdown()` restricts previews to paths beneath the memory root that start with `sessions/`. The GUI source (`gui.tsx`, `gui.css`) builds to `dist/gui-experimental.cjs` with `npm run build:gui`.

| Tool Name | Required Inputs | Optional Inputs | Behavior |
| :--- | :--- | :--- | :--- |
| `memory_store` | `topic`, `tags`, `fact` | `id`, `supersedes`, `project` (default `global`), `core` (`boolean`) | Creates `topics/<topic>.md` if missing, registers it in `memory.md`, updates in place when `id` exists (or assigns the next `<prefix>-<nnn>` ID), prunes `supersedes` IDs, and updates `vectors.json`. |
| `memory_delete` | `id` | *(none)* | Deletes one or more memory entries by ID (or comma-separated IDs) from `topics/*.md` or `sessions/*.md` and updates `vectors.json`. |
| `memory_search` | `query` | `mode` (`hybrid`, `semantic`, `grep`), `topN` (default `8`), `project` (`all`, `global`, or project slug), `coreOnly` (`boolean`) | Searches topic facts and session checkpoints and returns ranked entries with scores, IDs, dates, file paths, tags, and facts. |
| `memory_checkpoint` | `slug`, `title`, `summary` | `project` (default `global`), `contextPct` | Writes `sessions/YYYY-MM-DD_<slug>-<NN>.md`, updates `.session-state`, and indexes the checkpoint into `vectors.json`. |

### 8. Token Usage Breakdown

Local embedding, TUI browsing, and direct `/memory-add`, `/memory-delete`, and `/memory-import` commands use zero LLM tokens:

| Operation | Token Cost | Why |
| :--- | :--- | :--- |
| Interactive `/memory` TUI modal (`Ctrl+M`) | **0 tokens** | Reads `vectors.json` and `sessions/*.md` directly from disk and runs `Xenova/all-MiniLM-L6-v2` locally on CPU without an LLM request |
| Direct TUI fact storage & deletion (`/memory-add`, `/memory-delete`) | **0 tokens** | Appends or deletes entries in `topics/*.md` and updates `vectors.json` locally in Node.js |
| History & rule import (`/memory-import`, `Ctrl+B`) | **0 tokens** | Parses `AGENTS.md` / `CLAUDE.md` rules and reads compacted `opencode.db` sessions directly via SQLite and local embeddings |
| Automatic compaction checkpoint (`compaction` hook) | **0 extra turn tokens** | Captures the existing compaction summary event and indexes it locally into `sessions/*.md` and `vectors.json` |
| Standalone CLI (`npx @nandoblanco/opencode-local-memory ...`) | **0 tokens** | Runs directly in Node.js outside the model turn |
| Desktop Manager and RPC operations | **0 tokens** | Queries and updates local memory through `MemoryRpc` without a model turn |
| Per-turn auto-recall (`context` hook) & agent tools | **Variable system/schema and recalled-content tokens** | Injects instructions, pinned `core` memories, and matching facts (`score >= 0.38`, max `topK = 6`); cost grows with their content and the selected model's tokenizer |

## Directory Structure

```text
~/.config/opencode/memory/
├── memory.md                  # Global index of topic files
├── vectors.json               # Local 384-dim embeddings cache (auto-maintained)
├── topics/
│   ├── preferences.md         # User coding style and workflow rules
│   ├── decisions.md           # Architectural and cross-project decisions
│   ├── environment.md         # Machine, OS, paths, and tooling facts
│   └── agent-behavior.md      # Corrections and operational protocols
└── sessions/
    ├── README.md
    └── YYYY-MM-DD_slug-01.md  # Distilled session checkpoints
```

Each entry in `topics/<topic>.md` uses a clean, human-editable block format:

```yaml
- id: dec-016
  date: 2026-10-25
  project: global
  core: true
  tags: [opencode, plugin, local-memory, self-contained]
  fact: All persistent memory rules are injected directly by opencode-local-memory's context hook.
```

## CLI Commands

```sh
# Optional CLI setup: updates opencode.jsonc, scaffolds memory/, and warms vectors.json
npx @nandoblanco/opencode-local-memory install [--dir /path/to/memory] [--import]

# Import existing AGENTS.md/CLAUDE.md rules and compacted session summaries from opencode.db
npx @nandoblanco/opencode-local-memory import [--dir /path/to/memory] [--db /path/to/opencode.db] [--agents /path/to/AGENTS.md] [--limit 40]

# Incrementally sync topics/*.md and sessions/*.md into vectors.json
npx @nandoblanco/opencode-local-memory sync

# Hybrid, semantic, or exact keyword search
npx @nandoblanco/opencode-local-memory search "query" [hybrid|semantic|grep] [topN]

# Exact keyword grep
npx @nandoblanco/opencode-local-memory recall "exact keyword"

# Store a new fact from the command line
npx @nandoblanco/opencode-local-memory store decisions "arch, api" "Use REST endpoints for batch exports."

# Delete one or more entries by ID (or comma-separated IDs)
npx @nandoblanco/opencode-local-memory delete dec-002

# Deduplicate topic facts, prune auto-compaction stub files, and resync vectors.json
npx @nandoblanco/opencode-local-memory maintain [--dir /path/to/memory] [--prune-imported]
```

## Configuration Options

Options can be passed in `~/.config/opencode/opencode.jsonc` or via environment variables:

```jsonc
{
	"plugins": [
		{
			"package": "@nandoblanco/opencode-local-memory",
			"options": {
				"directory": "~/.config/opencode/memory",
				"minScore": 0.38,
				"topK": 6,
				"dialogWidth": "80%"
			}
		}
	]
}
```

| Option | Env Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `directory` | `OPENCODE_MEMORY_DIR` | `~/.config/opencode/memory` | Path to the persistent memory directory (`memory.md`, `topics/`, `sessions/`, `vectors.json`) |
| `minScore` | *(none)* | `0.38` | Minimum hybrid similarity score (`0.0`-`1.0`) for per-prompt auto-recall injection |
| `topK` | *(none)* | `6` | Maximum auto-recalled facts injected per turn |
| `dialogWidth` | `OPENCODE_MEMORY_DIALOG_WIDTH` | `"80%"` | Width of the centered `/memory` TUI modal (`"80%"` or column count like `120`; also respects `OPENCODE_DIALOG_WIDTH`) |
| `umbrellaDirs` | `OPENCODE_MEMORY_UMBRELLA_DIRS` | `[]` | Extra parent folder names (array or comma-separated env var) treated as umbrella workspace roots alongside defaults (`git`, `clients`, `projects`, `repos`, `workspace`, `code`, `dev`, `src`) |
| `ruleFiles` | *(none)* | `[]` | Additional absolute Markdown instruction paths for advisory overlap checks |
| `skillDirectories` | *(none)* | Conventional user/project skill directories | Optional array replacing default skill directories for advisory overlap checks |

## License

MIT
