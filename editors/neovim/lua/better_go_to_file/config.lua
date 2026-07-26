local M = {}
local validate

local valid_borders = {
  bold = true,
  double = true,
  none = true,
  rounded = true,
  shadow = true,
  single = true,
  solid = true,
}

local valid_gitignored_visibility = {
  auto = true,
  hide = true,
  show = true,
}

local valid_scoring_presets = {
  balanced = true,
  exact = true,
  fuzzy = true,
  nearby = true,
  recent = true,
}

local defaults = {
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
}

function M.defaults()
  return vim.deepcopy(defaults)
end

function M.resolve(options)
  if options ~= nil and type(options) ~= "table" then
    error("better_go_to_file.setup options must be a table")
  end

  local resolved = vim.tbl_deep_extend("force", M.defaults(), options or {})

  validate(resolved)

  if not resolved.state_directory then
    resolved.state_directory = vim.fs.joinpath(
      vim.fn.stdpath("state"),
      "better-go-to-file",
      "neovim"
    )
  end

  return resolved
end

function M.to_engine_config(config)
  local search = config.search

  return {
    customScoringPreset = search.custom_scoring_preset,
    excludedDirectories = search.excluded_directories,
    gitignoredVisibility = search.gitignored_visibility,
    maxFileCount = search.max_file_count,
    maxVisibleResults = search.max_visible_results,
    scoringPreset = search.scoring_preset,
  }
end

local function assert_number_in_range(value, label, minimum, maximum)
  if type(value) ~= "number" or value < minimum or value > maximum then
    error(("%s must be a number between %s and %s"):format(label, minimum, maximum))
  end
end

local function assert_integer_in_range(value, label, minimum, maximum)
  assert_number_in_range(value, label, minimum, maximum)

  if value % 1 ~= 0 then
    error(("%s must be an integer"):format(label))
  end
end

validate = function(config)
  if type(config.engine) ~= "table" then
    error("engine must be a table")
  end

  local command = config.engine.command

  if command ~= nil and type(command) ~= "table" and type(command) ~= "function" then
    error("engine.command must be an argv table or a function returning one")
  end

  if type(command) == "table" then
    if #command == 0 then
      error("engine.command must not be empty")
    end

    for index, argument in ipairs(command) do
      if type(argument) ~= "string" or argument == "" then
        error(("engine.command[%d] must be a non-empty string"):format(index))
      end
    end
  end

  assert_integer_in_range(
    config.engine.max_protocol_line_bytes,
    "engine.max_protocol_line_bytes",
    1024,
    64 * 1024 * 1024
  )
  assert_integer_in_range(
    config.engine.request_timeout_ms,
    "engine.request_timeout_ms",
    100,
    10 * 60 * 1000
  )
  assert_integer_in_range(
    config.engine.startup_timeout_ms,
    "engine.startup_timeout_ms",
    100,
    10 * 60 * 1000
  )

  if config.keymaps.open ~= nil and type(config.keymaps.open) ~= "string" then
    error("keymaps.open must be a string or nil")
  end

  if config.roots ~= nil and type(config.roots) ~= "table" and type(config.roots) ~= "function" then
    error("roots must be a list or a function returning a list")
  end

  if config.state_directory ~= nil and type(config.state_directory) ~= "string" then
    error("state_directory must be a string or nil")
  end

  if
    config.search.excluded_directories ~= nil
    and type(config.search.excluded_directories) ~= "table"
  then
    error("search.excluded_directories must be a list or nil")
  end

  if type(config.search.excluded_directories) == "table" then
    if #config.search.excluded_directories > 256 then
      error("search.excluded_directories must contain at most 256 items")
    end

    for index, directory in ipairs(config.search.excluded_directories) do
      if type(directory) ~= "string" or directory == "" or #directory > 1024 then
        error(("search.excluded_directories[%d] must be a non-empty string"):format(index))
      end
    end
  end

  if not valid_gitignored_visibility[config.search.gitignored_visibility] then
    error("search.gitignored_visibility must be show, auto, or hide")
  end

  if not valid_scoring_presets[config.search.scoring_preset] then
    error("search.scoring_preset must be balanced, exact, recent, nearby, or fuzzy")
  end

  assert_integer_in_range(
    config.search.max_file_count,
    "search.max_file_count",
    0,
    10000000
  )
  assert_integer_in_range(
    config.search.max_visible_results,
    "search.max_visible_results",
    1,
    1000
  )
  assert_number_in_range(config.ui.width, "ui.width", 0.2, 1)
  assert_number_in_range(config.ui.height, "ui.height", 0.15, 0.9)

  if not valid_borders[config.ui.border] then
    error("ui.border is not a supported Neovim border style")
  end

  if type(config.ui.prompt) ~= "string" then
    error("ui.prompt must be a string")
  end
end

return M
