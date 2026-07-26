# Better Go To File for Neovim

The Neovim adapter uses the same search and ranking engine as the VS Code and Cursor extension. A
native floating picker talks to one long-lived local engine over stdio, so typing does not start a
new process. It has no Telescope or other Lua plugin dependency.

## Requirements

- Neovim 0.10 or newer.
- A release archive needs Node.js or Bun to run its bundled `bin/bgf-engine.js`.
- A source checkout needs Bun for the TypeScript engine fallback.
- Git is optional. Git repositories get tracked, ignored, and untracked file context; ordinary
  directories use the filesystem index.

## Install a release archive

Download `better-go-to-file-neovim.tar.gz` from a
[GitHub release](https://github.com/Braden1996/BetterGoToFile/releases) that includes the Neovim
asset. Older releases may contain only a VSIX.

The archive contains one top-level plugin directory:

```text
better-go-to-file.nvim/
├── bin/bgf-engine.js
├── doc/better-go-to-file.txt
├── lua/better_go_to_file/
├── plugin/better-go-to-file.lua
├── engine.json
└── README.md
```

The directory named `better-go-to-file.nvim`—not the directory containing the archive—is the
plugin root.

### Native Neovim package

First inspect your data directory with `:echo stdpath("data")`. On Unix-like systems it is usually
`~/.local/share/nvim`. Extract the archive beneath a `start` package directory:

```sh
mkdir -p ~/.local/share/nvim/site/pack/better-go-to-file/start
tar -xzf ~/Downloads/better-go-to-file-neovim.tar.gz \
  -C ~/.local/share/nvim/site/pack/better-go-to-file/start
```

This produces:

```text
~/.local/share/nvim/site/pack/better-go-to-file/start/better-go-to-file.nvim
```

Neovim loads packages under `start` automatically. Run `:helptags ALL` once after installation if
`:help better-go-to-file` is not available.

### lazy.nvim

Extract the release archive somewhere stable, then point lazy.nvim at the extracted plugin root:

```sh
mkdir -p ~/.local/share/better-go-to-file-dist
tar -xzf ~/Downloads/better-go-to-file-neovim.tar.gz \
  -C ~/.local/share/better-go-to-file-dist
```

```lua
{
  dir = vim.fn.expand("~/.local/share/better-go-to-file-dist/better-go-to-file.nvim"),
  name = "better-go-to-file",
  opts = {
    keymaps = {
      open = "<C-p>",
    },
  },
  config = function(_, opts)
    require("better_go_to_file").setup(opts)
  end,
}
```

For a source checkout, use the nested adapter directory instead:

```lua
{
  dir = "/path/to/BetterGoToFile/editors/neovim",
  name = "better-go-to-file",
  config = function()
    require("better_go_to_file").setup({
      keymaps = {
        open = "<C-p>",
      },
    })
  end,
}
```

The source form requires Bun in `PATH`. Pointing a plugin manager at the repository root is not
enough; the Neovim plugin root is `editors/neovim`.

### Other local-directory managers

Any manager that accepts a local plugin directory can use either the extracted release directory
or `/path/to/BetterGoToFile/editors/neovim`. For example, with vim-plug:

```vim
call plug#begin()
Plug '~/.local/share/better-go-to-file-dist/better-go-to-file.nvim'
call plug#end()

lua << EOF
require("better_go_to_file").setup({
  keymaps = {
    open = "<C-p>",
  },
})
EOF
```

## Quick setup

No global key is claimed by default:

```lua
require("better_go_to_file").setup({
  keymaps = {
    open = "<C-p>",
  },
})
```

Alternatively, map the stable plug mapping yourself:

```lua
vim.keymap.set("n", "<leader>ff", "<Plug>(BetterGoToFile)")
```

Calling `setup()` again closes an active picker, stops existing workspace engines, removes a
previous configured keymap when necessary, and applies the new configuration.

## Complete configuration

The example below shows every setup option and its default:

```lua
require("better_go_to_file").setup({
  engine = {
    -- nil, an argv list, or a function returning an argv list.
    command = nil,
    max_protocol_line_bytes = 16 * 1024 * 1024,
    request_timeout_ms = 30000,
    startup_timeout_ms = 120000,
  },
  keymaps = {
    open = nil,
  },
  -- nil, a list, or a function returning a list. See Workspace roots.
  roots = nil,
  search = {
    custom_scoring_preset = nil,
    excluded_directories = nil,
    gitignored_visibility = "auto",
    max_file_count = 0,
    max_visible_results = 100,
    scoring_preset = "balanced",
  },
  -- nil resolves to stdpath("state") .. "/better-go-to-file/neovim".
  state_directory = nil,
  ui = {
    border = "rounded",
    height = 0.55,
    prompt = " Search files › ",
    width = 0.72,
  },
})
```

### Option reference

| Option                           | Default      | Meaning                                                                                                                                                       |
| -------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine.command`                 | `nil`        | Explicit argv list, or a function returning one. No shell is used. See Engine resolution.                                                                     |
| `engine.max_protocol_line_bytes` | `16777216`   | Maximum response line accepted from the engine. Allowed range: 1 KiB–64 MiB.                                                                                  |
| `engine.request_timeout_ms`      | `30000`      | Search and selection timeout; graceful shutdown is capped at one second. Allowed range: 100–600000 ms.                                                        |
| `engine.startup_timeout_ms`      | `120000`     | Initial engine/index and explicit refresh timeout. Allowed range: 100–600000 ms.                                                                              |
| `keymaps.open`                   | `nil`        | Optional normal-mode mapping that opens the picker.                                                                                                           |
| `roots`                          | `nil`        | Workspace roots. By default, the nearest Git root is used, then the current working directory.                                                                |
| `search.custom_scoring_preset`   | `nil`        | Optional Lua table layered over `search.scoring_preset`; nested override names use camelCase.                                                                 |
| `search.excluded_directories`    | `nil`        | Replaces the engine's excluded directory list. `nil` uses `.git`, `node_modules`, `dist`, `out`, `.next`, `.nx`, `.turbo`, and `coverage`.                    |
| `search.gitignored_visibility`   | `"auto"`     | `"show"` includes ignored files, `"hide"` excludes them, and `"auto"` reveals directly indexed ignored files only for an exact filename-with-extension query. |
| `search.max_file_count`          | `0`          | Maximum indexed files across all roots; `0` means unlimited. Allowed range: 0–10000000.                                                                       |
| `search.max_visible_results`     | `100`        | Maximum rows returned to the picker. Allowed range: 1–1000.                                                                                                   |
| `search.scoring_preset`          | `"balanced"` | One of `"balanced"`, `"exact"`, `"recent"`, `"nearby"`, or `"fuzzy"`.                                                                                         |
| `state_directory`                | see above    | Base directory for frecency and query-selection state. Each root set gets an isolated hashed subdirectory.                                                    |
| `ui.border`                      | `"rounded"`  | One of `"bold"`, `"double"`, `"none"`, `"rounded"`, `"shadow"`, `"single"`, or `"solid"`.                                                                     |
| `ui.height`                      | `0.55`       | Results-window fraction of editor height. Allowed range: 0.15–0.9.                                                                                            |
| `ui.prompt`                      | shown above  | Prompt text displayed by the prompt buffer. It is never included in the search query.                                                                         |
| `ui.width`                       | `0.72`       | Picker fraction of editor width. Allowed range: 0.2–1.                                                                                                        |

`excluded_directories` accepts at most 256 non-empty directory segment names. Supplying a list
replaces, rather than extends, the default list.

### Custom scoring overrides

The outer Neovim options use `snake_case`; keys inside `custom_scoring_preset` use the
editor-neutral engine's `camelCase` schema:

```lua
search = {
  scoring_preset = "balanced",
  custom_scoring_preset = {
    frecencyHalfLifeDays = 14,
    visits = {
      explicitOpenWeight = 3,
    },
    ranking = {
      lexical = {
        basenameExactScore = 6500,
      },
      context = {
        frecencyQueryMultiplier = 165,
      },
    },
  },
}
```

Supported override keys are:

- `frecencyHalfLifeDays`
- `visits.implicitOpenWeight`, `visits.explicitOpenWeight`, `visits.editorDwellMs`, and
  `visits.duplicateVisitWindowMs`
- `ranking.lexical.basenameExactScore`, `pathExactScore`, `basenamePrefixScore`,
  `pathPrefixScore`, `basenameBoundaryScore`, `pathBoundaryScore`,
  `basenameSubstringScore`, `pathSubstringScore`, `basenameFuzzyBonus`, and `pathFuzzyBonus`
- `ranking.context.frecencyQueryMultiplier`, `frecencyBrowseMultiplier`,
  `trackedQueryBoost`, `ignoredQueryPenalty`, `untrackedQueryPenalty`, `openQueryBoost`,
  `activeQueryBoost`, `sameDirectoryQueryBoost`, `sharedPrefixSegmentQueryBoost`, and
  `sharedPrefixSingleQueryBoost`

Unknown keys, non-numeric or non-finite values, and invalid object shapes are ignored. Negative
`frecencyHalfLifeDays` values are clamped to 1; other negative numeric overrides are clamped to 0,
and visit timing fields are rounded to integers.

Neovim currently records explicit picker selections. The shared override schema also accepts
implicit-open and dwell settings, but the Neovim adapter does not currently produce implicit
editor-dwell visits.

## Workspace roots

With `roots = nil`, the adapter starts from the current buffer path, finds the nearest ancestor
containing `.git`, and falls back to the current working directory. Roots can be path strings or
tables with a display name:

```lua
require("better_go_to_file").setup({
  roots = {
    "/workspace/api",
    { path = "/workspace/web", name = "frontend" },
  },
})
```

A function can choose roots from the current buffer:

```lua
require("better_go_to_file").setup({
  roots = function(context)
    local buffer_path = vim.api.nvim_buf_get_name(context.bufnr)

    return {
      vim.fs.root(buffer_path, ".git") or vim.uv.cwd(),
    }
  end,
})
```

Paths are expanded, normalized, resolved through the filesystem when possible, deduplicated, and
sorted. They must name existing directories. A root set can contain at most 32 roots.

One persistent engine is retained for each distinct root set. Up to four root-set clients are kept;
using a fifth stops and evicts the least recently used one. Each set stores state below a separate
hash of `state_directory`, preventing multiple projects from sharing frecency or query learning.

## Engine resolution

The adapter resolves the engine in this order:

1. `engine.command`, as an argv list or a function returning one.
2. An executable `bin/bgf-engine` (`bin/bgf-engine.exe` on Windows).
3. `bin/bgf-engine.js`, run with Node.js when available, otherwise Bun.
4. In a repository checkout, `bun run <repository>/src/sidecar/bgf-engine.ts`.

Commands are passed directly to `vim.system`; they are never interpolated by a shell:

```lua
require("better_go_to_file").setup({
  engine = {
    command = { "node", "/absolute/path/to/bgf-engine.js" },
  },
})
```

The engine starts lazily when a picker or reindex request first needs it. It remains alive for
later searches in the same root set and shuts down when evicted, when `setup()` is called again, or
when Neovim exits.

## Commands

- `:BetterGoToFile [initial query]` opens the picker, optionally with initial text.
- `:BetterGoToFileReindex` explicitly rebuilds the current root set's file index and reports the
  resulting file count.
- `:checkhealth better_go_to_file` checks Neovim, engine resolution, roots, the state directory,
  and active engine status.

Saving a file inside an active root set requests a debounced background reindex. The adapter does
not install recursive filesystem watchers. Use `:BetterGoToFileReindex` after external or bulk
filesystem changes.

## Picker mappings

These mappings are local to the prompt buffer in insert and normal mode:

| Mapping            | Action                                           |
| ------------------ | ------------------------------------------------ |
| `<CR>`             | Open in the original window                      |
| `<C-s>`            | Open in a horizontal split                       |
| `<C-v>`            | Open in a vertical split                         |
| `<C-t>`            | Open in a new tab                                |
| `<C-n>` / `<Down>` | Select the next result                           |
| `<C-p>` / `<Up>`   | Select the previous result                       |
| `<PageDown>`       | Move forward ten results                         |
| `<PageUp>`         | Move backward ten results                        |
| `<Esc>` / `<C-c>`  | Close the picker and restore the original window |

Selection movement wraps around the result list.

### Line and column navigation

Append `:line` or `:line:column` to the file query:

```text
queryCompiler:42
queryCompiler:42:7
```

The suffix is removed before ranking. After opening the selected file, line and column values are
clamped to the buffer and columns are interpreted as character positions, including on UTF-8 text.

The Neovim adapter does **not** currently implement `query@symbol` navigation. An `@symbol` suffix
does not invoke a symbol picker; use Neovim or an LSP command after opening the file.

## Result publication and stability

The initial picker open and every actual prompt-value change receive a client-wide,
monotonically increasing revision from that root set's engine client. Repeated editor events that
contain the same value do not create another revision. Returning to an earlier value after an
intervening change is a new input change and receives a newer revision.

For each revision:

1. The adapter uses the raw query and the immutable context captured when the picker opened.
2. Existing rows remain unchanged while the new search is pending.
3. The result or error for the current revision can replace the rows at most once.
4. Late, stale, duplicate, mismatched, and closed-picker responses are discarded.

Resize events, engine status, saves, reindex completion, and other background work cannot reorder
or republish the visible revision. Refreshed index data first becomes eligible on the next actual
input change.

If you accept while the current revision is pending, the prompt is temporarily locked and the
adapter waits for that exact revision. It never opens a result from the previous query.

## Health and troubleshooting

Run:

```vim
:checkhealth better_go_to_file
```

The report includes:

- whether Neovim 0.10+ is running;
- the resolved engine argv;
- each resolved workspace root;
- whether the state directory can be created;
- active engine count, status, and last fatal reason.

Common fixes:

- **No engine found:** install Node.js or Bun for a release archive. For a source checkout, install
  Bun or set `engine.command` explicitly.
- **Wrong plugin root:** point `runtimepath` or your manager at the extracted
  `better-go-to-file.nvim` directory, or at `editors/neovim` in a source checkout.
- **Invalid root:** make every configured root an existing directory, or remove `roots` to use the
  nearest Git root/current working directory.
- **State directory error:** set `state_directory` to a writable location.
- **Stale file list after external changes:** run `:BetterGoToFileReindex`, then change the prompt
  to start a new revision.
- **Engine failure:** inspect `:messages`, run health again, and restart Neovim or call `setup()`
  again after correcting the engine command.

## Development

From the repository root:

```sh
bun install --frozen-lockfile
bun run test:neovim
bun run bundle:engine
bun run package:neovim
```

`bun run package:neovim` writes:

```text
dist/release/better-go-to-file-neovim.tar.gz
```

Run the complete repository validation with:

```sh
bun run check
```
