# Configuration and command reference

This page is the authoritative user-facing reference for the shipped VS Code/Cursor settings,
commands, shortcuts, and Neovim setup options.

## VS Code and Cursor settings

All settings live under `betterGoToFile`.

| Setting                                      | Default                                                                  | Effect                                                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `replaceBuiltInGoToFile`                     | `false`                                                                  | Replaces `Cmd+P` on macOS and `Ctrl+P`/`Ctrl+E` on Windows/Linux while a workspace is open and focus is outside a terminal or Quick Pick. |
| `gitignored.visibility`                      | `"auto"`                                                                 | Chooses `"show"`, `"auto"`, or `"hide"` behavior for ignored files.                                                                       |
| `contributorRelationships.backgroundRefresh` | `true`                                                                   | Restores and refreshes local contributor history after picker-critical state is ready.                                                    |
| `workspaceIndex.fileGlob`                    | `"**/*"`                                                                 | Glob used by the watcher and filesystem fallback scanner.                                                                                 |
| `workspaceIndex.excludedDirectories`         | `[".git","node_modules","dist","out",".next",".nx",".turbo","coverage"]` | Directory segment names excluded from the file index.                                                                                     |
| `workspaceIndex.maxFileCount`                | `0`                                                                      | Maximum indexed files across the workspace; `0` disables the cap.                                                                         |
| `scoring.preset`                             | `"balanced"`                                                             | Selects `balanced`, `exact`, `recent`, `nearby`, or `fuzzy`.                                                                              |
| `scoring.customPreset`                       | `""`                                                                     | JSON object layered over the selected preset after validation. Invalid or unknown values are ignored.                                     |

`replaceBuiltInGoToFile` is application-scoped. The remaining settings can be configured through
the normal VS Code/Cursor Settings UI or `settings.json`.

### A practical default

```json
{
  "betterGoToFile.replaceBuiltInGoToFile": true,
  "betterGoToFile.gitignored.visibility": "auto",
  "betterGoToFile.scoring.preset": "balanced",
  "betterGoToFile.contributorRelationships.backgroundRefresh": true
}
```

Configuration changes are applied to the live runtime. Index-affecting changes schedule a new
index generation; they do not patch an already-published picker revision.

## Ignored-file visibility

### `auto`

This is the default. Ignored directory trees are not broadly exposed, but directly discovered
ignored files can appear for an exact filename query containing an extension:

- `.env.local`
- `Button.swift`
- `button.component.tsx`

Broad queries such as `button`, `mobile button`, or `src/button.tsx` continue to hide ignored
files. Visible ignored results use a distinct ignored-file icon treatment.

### `hide`

Ignored files remain hidden for every query.

### `show`

Ignored files and ignored-directory contents are eligible for indexing and ranking. This can add a
large amount of generated or dependency output in some repositories.

Changing this setting clears visibility-dependent search caches and requests a compatible index
refresh. A currently visible result list remains unchanged until the next input revision.

## Scoring presets

| Preset     | Intended behavior                                                                             |
| ---------- | --------------------------------------------------------------------------------------------- |
| `balanced` | Strong explicit filename intent with moderate local context. Recommended for most workspaces. |
| `exact`    | Larger exact/prefix gaps, lighter fuzzy and contextual influence.                             |
| `recent`   | More weight on recent and explicit opens, including the empty browse view.                    |
| `nearby`   | More weight on the active package, directory, open files, and nearby paths.                   |
| `fuzzy`    | More tolerant substring and ordered-character matching for abbreviations and rough input.     |

Every preset controls:

- lexical tier weights;
- editor-context weights;
- frecency half-life;
- implicit and explicit visit weights;
- editor dwell time;
- duplicate-visit suppression.

The confidence gate for VS Code/Cursor contributor and worktree priors is structural and applies
regardless of preset. A preset can change the lexical gap that feeds that gate, but it cannot remove
the absolute cap protecting a decisive textual winner.

## Custom scoring

`betterGoToFile.scoring.customPreset` is a JSON string, not a nested settings object. It is
sanitized and layered over the selected preset:

```json
{
  "betterGoToFile.scoring.preset": "balanced",
  "betterGoToFile.scoring.customPreset": "{\"frecencyHalfLifeDays\":14,\"visits\":{\"explicitOpenWeight\":3},\"ranking\":{\"context\":{\"openQueryBoost\":160}}}"
}
```

Expanded, the supported shape is:

```json
{
  "frecencyHalfLifeDays": 14,
  "visits": {
    "implicitOpenWeight": 1,
    "explicitOpenWeight": 3,
    "editorDwellMs": 900,
    "duplicateVisitWindowMs": 15000
  },
  "ranking": {
    "lexical": {
      "basenameExactScore": 6100,
      "pathExactScore": 5600,
      "basenamePrefixScore": 5100,
      "pathPrefixScore": 4550,
      "basenameBoundaryScore": 4500,
      "pathBoundaryScore": 3550,
      "basenameSubstringScore": 2800,
      "pathSubstringScore": 2300,
      "basenameFuzzyBonus": 1450,
      "pathFuzzyBonus": 700
    },
    "context": {
      "frecencyQueryMultiplier": 145,
      "frecencyBrowseMultiplier": 180,
      "trackedQueryBoost": 80,
      "ignoredQueryPenalty": 1800,
      "untrackedQueryPenalty": 1100,
      "openQueryBoost": 160,
      "activeQueryBoost": 80,
      "sameDirectoryQueryBoost": 90,
      "sharedPrefixSegmentQueryBoost": 28,
      "sharedPrefixSingleQueryBoost": 16
    }
  }
}
```

The example contains every supported field for discoverability and includes the three custom
values from the compact example above. An override normally needs just the fields being changed.
Negative values are clamped to their field minimum; non-finite numbers, invalid JSON, and unknown
fields or object shapes are ignored.

## Keyboard shortcuts

The replacement setting is the simplest way to take over Quick Open. To retain the built-in picker
and add a separate binding, use `Preferences: Open Keyboard Shortcuts (JSON)`:

```json
[
  {
    "key": "ctrl+u",
    "mac": "cmd+u",
    "command": "betterGoToFile.open",
    "when": "workspaceFolderCount > 0 && !inQuickOpen && !terminalFocus"
  }
]
```

User-defined bindings win over contributed defaults.

## Query syntax

| Form                       | Behavior                                                                  |
| -------------------------- | ------------------------------------------------------------------------- |
| `name path`                | Every whitespace-separated token must match.                              |
| `src/search/config`        | Path separators express path intent.                                      |
| `src\search\config`        | Backslashes are normalized to `/`.                                        |
| `file.ts:20`               | Open at one-based line 20.                                                |
| `file.ts:20:5`             | Open at one-based line 20, column 5.                                      |
| `file.ts@symbol`           | VS Code/Cursor: open the file and continue to native symbol Quick Access. |
| leading `>`, `@`, `#`, `:` | VS Code/Cursor: delegate to the corresponding native Quick Access mode.   |

Line and column navigation is shared with Neovim. Symbol continuation and native Quick Access
delegation are VS Code/Cursor adapter features.

## VS Code and Cursor commands

### Main navigation

| Title                                   | Command ID                          | Behavior                                                                                      |
| --------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------- |
| Better Go To File: Open                 | `betterGoToFile.open`               | Open or refocus the main picker.                                                              |
| Better Go To File: Related Files        | `betterGoToFile.relatedFiles`       | Combine imports, Git co-change history, conventional families, names, directories, and scope. |
| Better Go To File: Open Counterpart     | `betterGoToFile.openCounterpart`    | Rank conventional role pairs for the active file.                                             |
| Better Go To File: Recent Work Contexts | `betterGoToFile.recentWorkContexts` | Group recent and currently modified files into bounded feature sessions.                      |

### Contributor navigation

| Title                                         | Command ID                                        | Behavior                                                                                          |
| --------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Better Go To File: Contributor Relationships  | `betterGoToFile.openContributorRelationshipsView` | Open the relationship table and score components.                                                 |
| Better Go To File: File Experts               | `betterGoToFile.fileExperts`                      | Rank canonical contributors for the active file, then optionally search that contributor's files. |
| Better Go To File: Search Contributor's Files | `betterGoToFile.contributorFiles`                 | Choose a canonical contributor and filter their captured current file history.                    |

### Ranking inspection and control

| Title                                     | Command ID                            | Behavior                                                            |
| ----------------------------------------- | ------------------------------------- | ------------------------------------------------------------------- |
| Better Go To File: Explain Current Result | `betterGoToFile.explainCurrentResult` | Explain a captured row or the active file against a supplied query. |
| Better Go To File: Ranking Preferences    | `betterGoToFile.rankingPreferences`   | Pin, unpin, remove, or reset query-selection associations.          |
| Better Go To File: Open (debug)           | `betterGoToFile.openDebug`            | Open the main picker with score details on every row.               |

### Index and diagnostics

| Title                                       | Command ID                          | Behavior                                                                                               |
| ------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Better Go To File: Reindex Now              | `betterGoToFile.reindex`            | Request a full live workspace refresh.                                                                 |
| Better Go To File: Index Health             | `betterGoToFile.indexHealth`        | Capture cache source, timing, Git coverage, limits, persistence, and error diagnostics.                |
| Better Go To File: Benchmark This Workspace | `betterGoToFile.benchmarkWorkspace` | Measure representative cold/warm core and full-pipeline latency.                                       |
| Better Go To File: Inspect Icons            | `betterGoToFile.inspectIcons`       | Report how the active icon theme resolves sampled file names, extensions, language IDs, and fallbacks. |

The status-bar item summarizes index activity and file count. Its hover includes richer readiness,
cache, Git, contributor, and refresh diagnostics.

## Result-row actions

VS Code/Cursor result rows expose:

- **Explain why this result ranked here** — recomputes the detailed breakdown for the row's
  published query using the search inputs retained for that input revision.
- **Pin or manage this query preference** — pins the current query-to-file association or opens the
  ranking-preference manager.

Stale row actions are rejected. An action cannot silently explain or pin a result from a different
input revision.

## Neovim configuration

The minimal setup installs no key unless one is configured:

```lua
require("better_go_to_file").setup({
  keymaps = {
    open = "<C-p>",
  },
})
```

The complete option shape and defaults are:

```lua
require("better_go_to_file").setup({
  engine = {
    command = nil,
    max_protocol_line_bytes = 16 * 1024 * 1024,
    request_timeout_ms = 30000,
    startup_timeout_ms = 120000,
  },
  keymaps = {
    open = nil,
  },
  roots = nil,
  search = {
    custom_scoring_preset = nil,
    excluded_directories = nil,
    gitignored_visibility = "auto",
    max_file_count = 0,
    max_visible_results = 100,
    scoring_preset = "balanced",
  },
  state_directory = nil,
  ui = {
    border = "rounded",
    height = 0.55,
    prompt = " Search files › ",
    width = 0.72,
  },
})
```

### Neovim roots

Without `roots`, the adapter uses the nearest Git root for the current buffer and falls back to
Neovim's current working directory.

Roots may be strings, named root objects, or a function:

```lua
require("better_go_to_file").setup({
  roots = function(context)
    return {
      { path = "/workspace/backend", name = "backend" },
      { path = "/workspace/frontend", name = "frontend" },
    }
  end,
})
```

Duplicate roots are removed and paths are canonicalized. At most 32 folders may belong to one
workspace client. Up to four root-specific clients are retained; opening a fifth workspace stops
and evicts the least recently used engine.

### Neovim engine command

The adapter resolves, in order:

1. a packaged `bin/bgf-engine` executable;
2. packaged `bin/bgf-engine.js` with Node.js, then Bun;
3. a source-checkout `src/sidecar/bgf-engine.ts` with Bun.

An override is always an argument list—never a shell string—and may be returned by a function:

```lua
require("better_go_to_file").setup({
  engine = {
    command = function()
      return { "node", "/absolute/path/to/bgf-engine.js" }
    end,
  },
})
```

### Neovim custom scoring

Unlike the VS Code setting, `custom_scoring_preset` is a native Lua table:

```lua
require("better_go_to_file").setup({
  search = {
    scoring_preset = "balanced",
    custom_scoring_preset = {
      visits = {
        explicitOpenWeight = 3,
      },
      ranking = {
        context = {
          openQueryBoost = 160,
        },
      },
    },
  },
})
```

It accepts the same sanitized shape documented under [Custom scoring](#custom-scoring).

### Neovim commands and mappings

- `:BetterGoToFile [initial query]`
- `:BetterGoToFileReindex`
- `:checkhealth better_go_to_file`
- `<Plug>(BetterGoToFile)`

| Picker mapping            | Action                     |
| ------------------------- | -------------------------- |
| `<CR>`                    | Open in the origin window  |
| `<C-s>`                   | Open in a horizontal split |
| `<C-v>`                   | Open in a vertical split   |
| `<C-t>`                   | Open in a new tab          |
| `<C-n>` / `<Down>`        | Select the next row        |
| `<C-p>` / `<Up>`          | Select the previous row    |
| `<PageDown>` / `<PageUp>` | Move ten rows              |
| `<Esc>` / `<C-c>`         | Close                      |

Writes inside a client's roots request one debounced background refresh. Refreshed files become
eligible on the next input revision and never patch visible rows.

For installation and troubleshooting, see the
[Neovim adapter guide](https://github.com/Braden1996/BetterGoToFile/blob/master/editors/neovim/README.md).

## Local state

VS Code/Cursor stores its versioned snapshots under the editor-managed extension storage
directory. Neovim defaults to:

```text
stdpath("state")/better-go-to-file/neovim/<workspace-hash>/
```

State is partitioned by workspace identity and written through temporary-file renames. Stores
coalesce writes, preserve mutations that arrive during an in-flight write, and retry bounded
transient failures.

The extension and sidecar do not transmit indexed paths, Git identities, query choices, or file
contents to a Better Go To File service.
