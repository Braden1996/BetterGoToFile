local M = {}
local is_case_insensitive

local function normalize_path(path)
  local expanded = path:sub(1, 1) == "~" and vim.fn.expand(path) or path
  local normalized = vim.fs.normalize(vim.fn.fnamemodify(expanded, ":p"))
  local real_path = (vim.uv or vim.loop).fs_realpath(normalized)

  normalized = real_path and vim.fs.normalize(real_path) or normalized
  local parent = vim.fs.dirname(normalized)

  if not parent or parent == normalized then
    return normalized
  end

  return normalized:gsub("[/\\]+$", "")
end

local function path_name(path)
  return vim.fs.basename(path)
end

local function normalize_root(item)
  if type(item) == "string" then
    local path = normalize_path(item)

    return {
      name = path_name(path),
      path = path,
    }
  end

  if type(item) ~= "table" or type(item.path) ~= "string" then
    error("Each Better Go To File root must be a path string or { path, name? } table")
  end

  local path = normalize_path(item.path)
  local name = type(item.name) == "string" and item.name or path_name(path)

  return {
    name = name,
    path = path,
  }
end

local function default_roots(context)
  local buffer = context and context.bufnr or vim.api.nvim_get_current_buf()
  local buffer_path = vim.api.nvim_buf_is_valid(buffer) and vim.api.nvim_buf_get_name(buffer) or ""
  local source = buffer_path ~= "" and buffer_path or (vim.uv or vim.loop).cwd()
  local git_root = source and vim.fs.root(source, ".git") or nil
  local root = git_root or (vim.uv or vim.loop).cwd()

  if not root or root == "" then
    return {}
  end

  return { root }
end

function M.resolve(config, context)
  local configured = config.roots
  local values

  if type(configured) == "function" then
    values = configured(context or {})
  elseif configured ~= nil then
    values = configured
  else
    values = default_roots(context)
  end

  if type(values) == "string" then
    values = { values }
  end

  if type(values) ~= "table" then
    error("Better Go To File roots must resolve to a list")
  end

  local seen = {}
  local roots = {}

  for _, value in ipairs(values) do
    local root = normalize_root(value)
    local key = is_case_insensitive() and root.path:lower() or root.path

    if not seen[key] then
      if #root.path > 32768 then
        error("Better Go To File workspace paths must not exceed 32768 bytes")
      end

      if #root.name > 1024 then
        error("Better Go To File workspace names must not exceed 1024 bytes")
      end

      if vim.fn.isdirectory(root.path) ~= 1 then
        error(("Better Go To File root is not a directory: %s"):format(root.path))
      end

      seen[key] = true
      table.insert(roots, root)
    end
  end

  if #roots == 0 then
    error("Better Go To File requires at least one workspace root")
  end

  if #roots > 32 then
    error("Better Go To File supports at most 32 workspace roots")
  end

  table.sort(roots, function(left, right)
    return left.path < right.path
  end)

  return roots
end

function M.key(roots)
  local paths = {}

  for _, root in ipairs(roots) do
    table.insert(paths, root.path)
  end

  return table.concat(paths, "\0")
end

function M.state_directory(base_directory, roots)
  return vim.fs.joinpath(base_directory, vim.fn.sha256(M.key(roots)):sub(1, 20))
end

function M.contains(roots, path)
  if type(path) ~= "string" or path == "" then
    return false
  end

  local normalized = normalize_path(path)
  local candidate = is_case_insensitive() and normalized:lower() or normalized

  for _, root in ipairs(roots) do
    local root_path = is_case_insensitive() and root.path:lower() or root.path
    local prefix = root_path:sub(-1) == "/" and root_path or root_path .. "/"

    if candidate == root_path or candidate:sub(1, #prefix) == prefix then
      return true
    end
  end

  return false
end

is_case_insensitive = function()
  local os_name = (vim.uv or vim.loop).os_uname().sysname

  return os_name == "Darwin" or os_name == "Windows_NT"
end

return M
