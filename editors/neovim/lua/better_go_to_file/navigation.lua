local M = {}

local function utf8_byte_column(line, character_column)
  local character_index = math.max(0, character_column - 1)
  local character_count = vim.fn.strchars(line)

  character_index = math.min(character_index, character_count)

  if vim.fn.has("nvim-0.11") == 1 then
    local ok, byte_index = pcall(
      vim.str_byteindex,
      line,
      "utf-32",
      character_index,
      false
    )

    if ok then
      return math.min(byte_index, #line)
    end
  end

  local ok, byte_index = pcall(vim.str_byteindex, line, character_index)

  return ok and math.min(byte_index, #line) or math.min(character_index, #line)
end

local function target_window(origin_window, mode)
  if origin_window and vim.api.nvim_win_is_valid(origin_window) then
    vim.api.nvim_set_current_win(origin_window)
  end

  if mode == "split" then
    vim.cmd("split")
  elseif mode == "vsplit" then
    vim.cmd("vsplit")
  elseif mode == "tab" then
    vim.cmd("tabnew")
  end

  return vim.api.nvim_get_current_win()
end

local function navigate_to_line(window, buffer, navigation)
  if not navigation or navigation.kind ~= "line" then
    return
  end

  local line_count = vim.api.nvim_buf_line_count(buffer)
  local line_number = math.max(1, math.min(navigation.line or 1, math.max(1, line_count)))
  local line = vim.api.nvim_buf_get_lines(buffer, line_number - 1, line_number, false)[1] or ""
  local byte_column = utf8_byte_column(line, navigation.column or 1)

  vim.api.nvim_win_set_cursor(window, { line_number, byte_column })
  pcall(vim.api.nvim_win_call, window, function()
    vim.cmd("normal! zz")
  end)
end

function M.open(path, options)
  options = options or {}

  local stat = (vim.uv or vim.loop).fs_stat(path)

  if not stat or stat.type ~= "file" then
    return false, ("File no longer exists: %s"):format(path)
  end

  local ok, result = pcall(function()
    local window = target_window(options.origin_window, options.mode or "edit")
    local buffer = vim.fn.bufadd(path)

    vim.fn.bufload(buffer)
    vim.api.nvim_win_set_buf(window, buffer)
    navigate_to_line(window, buffer, options.navigation)

    return {
      buffer = buffer,
      window = window,
    }
  end)

  if not ok then
    return false, tostring(result)
  end

  return true, result
end

M._utf8_byte_column = utf8_byte_column

return M
