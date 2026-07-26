local M = {}

function M.check()
  vim.health.start("Better Go To File")

  if vim.fn.has("nvim-0.10") == 1 then
    vim.health.ok(("Neovim %s is supported"):format(vim.version().major .. "." .. vim.version().minor))
  else
    vim.health.error("Neovim 0.10 or newer is required")
  end

  local plugin = require("better_go_to_file")
  local state = plugin._state()
  local client_module = require("better_go_to_file.client")
  local roots_module = require("better_go_to_file.roots")
  local command_ok, command = pcall(client_module.Client.resolve_command, state.config)

  if command_ok then
    vim.health.ok(("Engine command: %s"):format(table.concat(command, " ")))
  else
    vim.health.error(tostring(command))
  end

  local roots_ok, roots = pcall(roots_module.resolve, state.config, {
    bufnr = vim.api.nvim_get_current_buf(),
  })

  if roots_ok then
    for _, root in ipairs(roots) do
      vim.health.ok(("Workspace root: %s"):format(root.path))
    end
  else
    vim.health.warn(tostring(roots))
  end

  local state_directory = state.config.state_directory
  local mkdir_ok = pcall(vim.fn.mkdir, state_directory, "p")

  if mkdir_ok and vim.fn.isdirectory(state_directory) == 1 then
    vim.health.ok(("State directory: %s"):format(state_directory))
  else
    vim.health.error(("State directory is not writable: %s"):format(state_directory))
  end

  local client_count = vim.tbl_count(state.clients)

  vim.health.info(("%d workspace engine%s active"):format(
    client_count,
    client_count == 1 and "" or "s"
  ))

  for _, entry in pairs(state.clients) do
    local status = entry.client:status_snapshot()

    vim.health.info(("Engine status: %s"):format(status.status))

    if status.dead_reason then
      vim.health.warn(status.dead_reason)
    end
  end
end

return M
