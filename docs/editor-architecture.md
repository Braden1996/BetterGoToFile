# Cross-editor architecture

Better Go To File has one editor-neutral search engine and two host integrations:

- VS Code and Cursor call the engine in-process from the extension host.
- Neovim keeps a local JavaScript sidecar alive and talks to it over NDJSON on stdio.

The shared TypeScript core owns file-query parsing, lexical filtering, contextual ranking, ignored-file
visibility, incremental candidate reuse, and detached result snapshots. Each adapter still owns its
editor UI, file inventory, available context signals, refresh policy, persistence location,
navigation, and the final publication gate.

This distinction matters: sharing the ranker does not imply that every adapter currently supplies
every signal or exposes every command.

For adjacent documentation, see the [project README](../README.md), the
[configuration and command reference](configuration.md), the
[search-ranking design](scoring.md), the [development guide](development.md), and the
[Neovim adapter guide](https://github.com/Braden1996/BetterGoToFile/blob/master/editors/neovim/README.md).

## Runtime topology

```mermaid
flowchart LR
    subgraph vscode["VS Code / Cursor extension host"]
        VUI["QuickPick, commands, icons"]
        VRT["SearchRuntime"]
        VE["SearchEngine"]
        VUI --> VRT --> VE
    end

    subgraph neovim["Neovim"]
        NUI["Native Lua picker"]
        NC["Long-lived Lua client"]
        NUI --> NC
    end

    subgraph sidecar["Local sidecar process"]
        PS["NDJSON protocol server"]
        SS["EditorSearchService"]
        NE["SearchEngine"]
        PS --> SS --> NE
    end

    NC <-->|"one JSON object per line"| PS
    VE --> R["Shared ranking modules"]
    NE --> R
```

VS Code and Cursor avoid serialization on the typing path. Neovim avoids starting a process for
every keypress by retaining one sidecar per active root set.

## Code boundaries

| Path              | Responsibility                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/`       | Editor-neutral file/query DTOs, navigation parsing, `SearchEngine`, protocol types, and the TypeScript publication primitive.         |
| `src/search/`     | Lexical features, ranking, confidence gates, incremental cache, frecency, query-selection memory, diagnostics, and result projection. |
| `src/workspace/`  | Reusable Git/path models plus the VS Code workspace, Git-state, contributor, and persistence implementations.                         |
| `src/app/`        | VS Code/Cursor activation, QuickPick orchestration, commands, status UI, and navigation.                                              |
| `src/icons/`      | VS Code/Cursor file-icon-theme discovery and rendering.                                                                               |
| `src/sidecar/`    | Local filesystem/Git inventory, editor search service, bounded NDJSON dispatcher, and stdio entrypoint.                               |
| `editors/neovim/` | Native Lua roots, client lifecycle, floating picker, rendering, mappings, health checks, and navigation.                              |

`SearchFile` is the minimum shared file shape. An adapter may extend it with host-local handles,
such as `vscode.Uri`, but those values do not cross the sidecar protocol. Transport results instead
contain strings and plain data: identity, absolute and relative paths, directory, root, display
name, and Git tracking state.

## What is shared—and what is not

| Capability                                      | VS Code / Cursor       | Neovim                                                         |
| ----------------------------------------------- | ---------------------- | -------------------------------------------------------------- |
| Lexical matcher, presets, and bounded top-K     | Shared `SearchEngine`  | Shared `SearchEngine` in the sidecar                           |
| Incremental prefix candidate reuse              | Yes                    | Yes                                                            |
| Package-aware and multi-root identities         | Yes                    | Yes                                                            |
| Active-file and open-file context               | Yes                    | Yes                                                            |
| Tracked, untracked, and ignored classification  | Yes                    | Yes, sampled when the sidecar index is built or refreshed      |
| Explicit-open frecency                          | Yes                    | Yes                                                            |
| Query-to-file selection learning                | Yes                    | Yes                                                            |
| Implicit dwell-time visits                      | Yes                    | No                                                             |
| Contributor-history relationship prior          | Yes                    | No                                                             |
| Live worktree/session prior                     | Yes                    | No                                                             |
| Current file-icon-theme rendering               | Yes                    | No                                                             |
| Line and column navigation                      | Yes                    | Yes                                                            |
| Native symbol Quick Access continuation         | Yes                    | No                                                             |
| Related-file and contributor commands           | Yes                    | No                                                             |
| Persisted file and Git-classification snapshots | Yes                    | No; the long-lived process retains its current index in memory |
| Automatic refresh                               | Workspace/Git watchers | Debounced full refresh after a write                           |
| One result publication per input revision       | Yes                    | Yes, in both the Lua picker and sidecar server                 |

Neovim still uses local Git to enumerate files and classify tracking state. It does not currently
build the contributor graph or the weighted branch/staged/modified worktree overlay used by the
VS Code/Cursor adapter. Adding those signals to another adapter should extend the shared boundary
or protocol rather than reimplementing their scoring in the host language.

## VS Code and Cursor: in-process lifecycle

### Activation and shared runtime

The extension activates on one of its commands; it has no unconditional startup activation event.
Activation creates one `SearchRuntime` for the extension host. That runtime starts these stores and
indexes concurrently:

- the workspace file index;
- frecency;
- query-selection memory;
- Git tracking and worktree state;
- optional contributor relationships.

Contributor history is not a prerequisite for file search. When background refresh is enabled, it
starts warming shortly after the workspace index, frecency, and Git tracking have completed their
initial readiness work.

The runtime persists its state below the extension's workspace storage directory. Workspace-index,
Git-classification, frecency, query-selection, and contributor data have separate versioned
snapshots.

### Picker session

Only one main QuickPick is active at a time. Opening the command again refocuses it. A picker
session creates a `SearchEngine` over the runtime's current entry-array snapshot and loads the
active file-icon theme asynchronously.

The first result revision can publish when:

- the icon resolver has either loaded or fallen back; and
- the workspace index has entries, or its initial restore/live scan has completed with no entries.

If a cold revision has no publishable catalog yet, it remains unpublished and may capture the
first usable catalog when readiness changes. Once a publishable snapshot has been scheduled or
published, later runtime, Git, icon, configuration, active-editor, or tab events cannot republish
that revision.

Closing the picker disposes its timers and subscriptions. Opening a file records an explicit
frecency visit and the parsed search query's selection. VS Code/Cursor also records an implicit
visit after the configured editor dwell time.

### Index lifecycle

On activation, `WorkspaceFileIndex` first attempts to restore a configuration-compatible persisted
snapshot, then always schedules a live refresh. This lets a warm session become searchable before
the live enumeration finishes.

Once live:

- Git workspaces use bounded Git-backed enumeration;
- other workspace schemes use the VS Code filesystem API;
- nested workspace roots are assigned to one owner;
- create/delete events request a partial subtree refresh;
- ignore-rule, workspace-root, index-configuration, and relevant Git-metadata watcher events can
  request a full refresh;
- watcher requests are merged and debounced;
- failed refreshes retain the last known-good entries and retry with a bounded backoff.

Replacing the entry array clears the picker's prefix cache when a later input revision samples the
new catalog. It never patches rows already published for an earlier revision.

## Neovim: roots, clients, and sidecars

### Root resolution

By default, the Lua adapter selects the nearest Git root for the current buffer and falls back to
Neovim's current working directory. `setup()` may instead provide up to 32 path strings or named
root objects, directly or from a function.

Roots are normalized, deduplicated, and sorted. The normalized root list forms the client-cache key.
The adapter also hashes that key into a root-set-specific directory below its configured state
directory.

### Client retention

The Lua adapter retains at most four root-set clients:

1. opening a picker resolves its current root set;
2. an existing client for that set is reused;
3. otherwise the least-recently-used client is stopped when the cache is full;
4. the new client starts its sidecar lazily on the first request.

Calling `setup()` again closes the active picker and stops all retained clients before applying the
new configuration. `VimLeavePre` also stops every client. A normal stop requests protocol shutdown,
closes stdin, and arms a short forced-termination fallback.

The command resolver tries, in order:

1. the configured argv list or argv-producing function;
2. a packaged native `bin/bgf-engine` when present;
3. packaged `bin/bgf-engine.js` under Node.js, then Bun;
4. the repository TypeScript entrypoint under Bun for a source checkout.

Commands are passed as argv to `vim.system`; no shell is inserted.

### Process and state lifecycle

Initialization sends the root list, search configuration, protocol version, and root-set state
directory. The sidecar builds its initial catalog before returning `ready`. It persists frecency
and query-selection memory in that state directory; its file catalog is in-memory and is rebuilt
after a process restart.

The sidecar has no recursive filesystem watcher. `BufWritePost` asks each client whose roots contain
the written path for a debounced refresh. `:BetterGoToFileReindex` requests the same refresh
explicitly. Multiple refresh requests during an active build are coalesced into at most one queued
follow-up build.

A completed refresh atomically replaces the sidecar's file array and lookup maps. Its response
contains only the new index revision and file count—never replacement rows.

If the process or protocol fails, pending requests fail and health state records the reason. A
later request can start a fresh process after the old process has exited; it does not reuse the
failed process's in-memory index.

## The per-input publication invariant

The visible-row contract is:

```text
initial picker input or later input change
  -> allocate one monotonically increasing revision
  -> capture one publishable catalog/config snapshot
  -> resolve the available context and rank synchronously once
  -> replace the visible result rows at most once
```

A published result array is detached from later search-engine work. Background refreshes and state
changes become eligible only when a subsequent input revision runs.

The VS Code ranking context includes lazy store callbacks rather than a fully detached context
object. Those callbacks are evaluated during the synchronous scoring call; the detached result
snapshot and one-shot publication gate are what prevent later store changes from mutating visible
rows.

The contract applies to the result rows. Busy indicators, titles, selection, and window geometry
may still change without changing the published list.

### VS Code/Cursor enforcement

`SearchResultPublication` starts at revision `0`, which represents the initial picker value.
`onDidChangeValue` advances it once for each later input change. A zero-delay scheduler uses a
separate generation token to invalidate superseded callbacks.

Before assigning `quickPick.items`, the adapter must successfully consume the current revision's
publication token. The same token gates error rows. Therefore an icon completion, index event, Git
event, stale timer, or readiness callback cannot perform a second assignment for a published
revision.

If the user accepts while the current revision is scheduled but not yet published, the adapter
synchronously publishes that exact captured snapshot before resolving the selected row. Result-row
actions also carry their query, revision, and explanation snapshot; stale actions are rejected.

### Neovim and protocol-server enforcement

The Neovim client allocates revisions monotonically across picker sessions for the same retained
client. The Lua picker records the latest input and validates all of these before replacing its
result buffer:

- request ID;
- search revision;
- raw query;
- picker request token;
- one-shot publication state.

Old rows remain visible while a newer revision is pending. A late or duplicate response cannot
replace them. Accepting a pending revision disables prompt editing and waits for that exact
revision rather than opening a stale row.

The sidecar independently applies the same policy. Its protocol server stores only one pending
search request, so rapid input replaces queued work instead of building a FIFO backlog. Lower
revisions, duplicate published revisions, and reuse of one revision for conflicting input are
rejected. A newer revision that arrives while initialization is pending supersedes the older
mailbox entry.

These are separate defenses:

- the server prevents stale or duplicate result messages from being produced;
- the Lua picker prevents a malformed, reordered, duplicated, or obsolete response from changing
  the buffer.

## NDJSON protocol version 1

The sidecar accepts one JSON request per line on stdin and emits one JSON response per line on
stdout. Diagnostics are written to stderr. Transport request IDs and input revisions are separate:

- `id` correlates one request and response;
- `revision` identifies the input value whose rows may be published.

### Requests

```json
{"id":1,"type":"initialize","protocolVersion":1,"workspaceFolders":[{"name":"repo","path":"/repo"}],"stateDirectory":"/state/neovim/repo","config":{"scoringPreset":"balanced","gitignoredVisibility":"auto","maxVisibleResults":100}}
{"id":2,"type":"search","revision":41,"query":"queryCompiler:42:7","activePath":"/repo/src/app.ts","openPaths":["/repo/src/app.ts"]}
{"id":3,"type":"select","revision":41,"query":"queryCompiler","identityPath":"src/queryCompiler.ts"}
{"id":4,"type":"refresh"}
{"id":5,"type":"shutdown"}
```

`initialize` must be the first request and is accepted once. Search may queue behind an
initialization already in progress. `select` records explicit frecency and query-selection state.
`refresh` rebuilds the catalog. `shutdown` disposes stores and flushes persisted learning state.

### Responses

- `ready` includes protocol/engine versions, capabilities, workspace roots, file count, and index
  revision;
- `results` includes request ID, input revision, raw and parsed queries, captured index revision,
  duration, bounded file rows, and an optional navigation target;
- `selected`, `refreshed`, and `stopped` acknowledge their respective operations;
- `error` includes a stable error code, message, and request ID when one could be read.

The current `ready` capabilities are `frecency`, `multi-root`, `query-learning`, `refresh`, and
`search`.

### Input and output bounds

| Value                               | Version 1 limit                                      |
| ----------------------------------- | ---------------------------------------------------- |
| Request line accepted by the engine | 1 MiB                                                |
| Workspace roots                     | 1–32                                                 |
| Workspace-root path / optional name | 32,768 / 1,024 characters                            |
| Search or selection query           | 4,096 characters                                     |
| Open paths                          | At most 2,048, each at most 32,768 characters        |
| Selection identity                  | At most 32,768 characters                            |
| Excluded-directory configuration    | At most 256 values, each at most 1,024 characters    |
| Visible result rows                 | Configurable from 1 to 1,000                         |
| Neovim response-decoder line limit  | 16 MiB by default; configurable from 1 KiB to 64 MiB |

IDs and revisions must be non-negative safe integers. The engine rejects malformed JSON, unknown
request types, unsupported protocol versions, invalid bounds, requests before initialization,
duplicate initialization, stale revisions, and conflicting revision reuse without terminating the
server.

There are no unsolicited result-bearing events. In particular, a refresh response cannot update
visible rows.

## Adding another editor

Do not port the scorer to another host language. Choose one of the two integration shapes instead.

### In-process TypeScript adapter

Use this when the editor host can load the bundled JavaScript directly and serialization would add
avoidable typing latency:

1. build immutable `SearchFile` records with normalized identities and precomputed search fields;
2. own one long-lived file inventory and create or retain a `SearchEngine` for the search session;
3. parse navigation with `parseFileQuery`;
4. capture only the context signals the host can provide;
5. allocate a revision for the initial input and every later input change;
6. gate the one visible row assignment with `SearchResultPublication`;
7. call `replaceFiles()` only for a new inventory and let the next input sample it;
8. record successful selections in frecency and query-selection stores;
9. keep host objects, icons, commands, and navigation outside the shared file shape.

### Sidecar adapter

Use this when the editor integration is written in another language:

1. start one engine per normalized root set and keep it alive;
2. provide an isolated, deterministic state directory for that root set;
3. validate protocol version and advertised capabilities after `ready`;
4. use independent monotonically increasing request IDs and input revisions;
5. retain only the newest queued search locally;
6. validate response ID, revision, raw query, and adapter generation;
7. publish rows at most once for the current input and keep old rows while it is pending;
8. send `select` only after a file opens successfully;
9. choose explicit, bounded refresh triggers instead of recursive watcher storms;
10. request `shutdown` and retain a forced-stop fallback.

The version 1 sidecar does not accept contributor or worktree-session priors from a host. Adding an
incompatible request or response field requires a protocol-version change in the TypeScript
schema, server, client, tests, packaged engine metadata, and every adapter. An additive optional
feature should also be advertised through `ready.capabilities`.

## Build artifacts

```sh
bun run bundle:vscode
bun run bundle:engine
bun run test:neovim
bun run check
```

- `out/extension.js` is the VS Code/Cursor extension-host bundle.
- `out/bgf-engine.js` is the Node.js-compatible sidecar bundle and is also runnable with Bun.
- `bun run package:neovim` places the sidecar, Lua adapter, help, README, engine metadata, and
  license in the Neovim release archive.

The VSIX does not embed the Neovim adapter or sidecar. They are released as a separate Neovim
archive.
