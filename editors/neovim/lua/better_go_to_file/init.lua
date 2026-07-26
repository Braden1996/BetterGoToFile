local M = {}

local client_module = require("better_go_to_file.client")
local config_module = require("better_go_to_file.config")
local picker_module = require("better_go_to_file.picker")
local roots_module = require("better_go_to_file.roots")

local MAX_CLIENTS = 4

local state = {
  active_picker = nil,
  client_access_sequence = 0,
  clients = {},
  config = nil,
  configured_keymap = nil,
  setup_complete = false,
}

local function notify_error(message)
  vim.notify(("Better Go To File: %s"):format(message), vim.log.levels.ERROR)
end

local function ensure_setup()
  if not state.setup_complete then
    M.setup()
  end
end

local function stop_clients(force)
  for _, entry in pairs(state.clients) do
    pcall(entry.client.stop, entry.client, { force = force })
  end

  state.clients = {}
  state.client_access_sequence = 0
end

local function install_global_events()
  local group = vim.api.nvim_create_augroup("BetterGoToFile", { clear = true })

  vim.api.nvim_create_autocmd("BufWritePost", {
    callback = function(event)
      local path = vim.api.nvim_buf_get_name(event.buf)

      if path == "" then
        return
      end

      for _, entry in pairs(state.clients) do
        if roots_module.contains(entry.roots, path) then
          entry.client:request_refresh()
        end
      end
    end,
    group = group,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    callback = function()
      stop_clients(false)
    end,
    group = group,
  })
end

local function install_configured_keymap(lhs)
  if state.configured_keymap and state.configured_keymap ~= lhs then
    pcall(vim.keymap.del, "n", state.configured_keymap)
  end

  state.configured_keymap = lhs

  if lhs then
    vim.keymap.set("n", lhs, function()
      M.open()
    end, {
      desc = "Better Go To File",
      silent = true,
    })
  end
end

local function resolve_roots(options)
  return roots_module.resolve(state.config, {
    bufnr = options and options.bufnr or vim.api.nvim_get_current_buf(),
  })
end

local function touch_client(entry)
  state.client_access_sequence = state.client_access_sequence + 1
  entry.last_used = state.client_access_sequence
end

local function evict_least_recently_used_client()
  local count = 0
  local oldest_key
  local oldest_entry

  for key, entry in pairs(state.clients) do
    count = count + 1

    if not oldest_entry or (entry.last_used or 0) < (oldest_entry.last_used or 0) then
      oldest_key = key
      oldest_entry = entry
    end
  end

  if count < MAX_CLIENTS or not oldest_entry then
    return
  end

  state.clients[oldest_key] = nil
  pcall(oldest_entry.client.stop, oldest_entry.client)
end

local function get_client(roots)
  local key = roots_module.key(roots)
  local entry = state.clients[key]

  if entry then
    touch_client(entry)
    return entry.client
  end

  evict_least_recently_used_client()

  local client = client_module.Client.new({
    config = state.config,
    roots = roots,
    state_directory = roots_module.state_directory(state.config.state_directory, roots),
  })

  state.clients[key] = {
    client = client,
    roots = roots,
  }
  touch_client(state.clients[key])

  return client
end

function M.setup(options)
  local resolved = config_module.resolve(options)
  local had_setup = state.setup_complete

  if had_setup then
    if state.active_picker and not state.active_picker.closed then
      state.active_picker:close()
    end

    stop_clients(false)
  end

  state.config = resolved
  state.setup_complete = true
  install_global_events()
  install_configured_keymap(resolved.keymaps.open)

  return M
end

function M.open(options)
  ensure_setup()
  options = options or {}

  if state.active_picker and not state.active_picker.closed then
    state.active_picker:focus()
    return state.active_picker
  end

  local ok, roots_or_error = pcall(resolve_roots, options)

  if not ok then
    notify_error(roots_or_error)
    return nil
  end

  local roots = roots_or_error
  local ok_client, client_or_error = pcall(get_client, roots)

  if not ok_client then
    notify_error(client_or_error)
    return nil
  end

  local picker

  picker = picker_module.Picker.new({
    client = client_or_error,
    config = state.config,
    on_close = function(closed_picker)
      if state.active_picker == closed_picker then
        state.active_picker = nil
      end
    end,
  })
  state.active_picker = picker
  picker:open({
    query = options.query or "",
  })

  return picker
end

function M.close()
  if state.active_picker then
    state.active_picker:close()
  end
end

function M.reindex(options)
  ensure_setup()

  local ok, roots_or_error = pcall(resolve_roots, options or {})

  if not ok then
    notify_error(roots_or_error)
    return
  end

  local ok_client, client_or_error = pcall(get_client, roots_or_error)

  if not ok_client then
    notify_error(client_or_error)
    return
  end

  client_or_error:refresh(function(error, response)
    vim.schedule(function()
      if error then
        notify_error(error)
        return
      end

      vim.notify(
        ("Better Go To File indexed %d files"):format(response.fileCount or 0),
        vim.log.levels.INFO
      )
    end)
  end)
end

function M._state()
  ensure_setup()

  return state
end

return M
