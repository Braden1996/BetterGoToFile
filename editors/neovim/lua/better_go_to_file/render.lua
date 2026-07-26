local M = {}

local function sanitize(value)
  return tostring(value or ""):gsub("[%z\1-\31\127]", " ")
end

local function display_line(item)
  local label = sanitize(item.basename)
  local directory = sanitize(item.directory)
  local workspace = sanitize(item.workspaceFolderName)
  local description = directory ~= "" and directory or "."

  if workspace ~= "" then
    description = workspace .. " · " .. description
  end

  return ("%s  %s"):format(label, description)
end

function M.prepare(items)
  local lines = {}

  for _, item in ipairs(items or {}) do
    table.insert(lines, display_line(item))
  end

  if #lines == 0 then
    lines[1] = "No matching files"
  end

  return lines
end

function M.publish(buffer, lines)
  if not vim.api.nvim_buf_is_valid(buffer) then
    return false
  end

  vim.bo[buffer].modifiable = true
  local ok, error = pcall(vim.api.nvim_buf_set_lines, buffer, 0, -1, false, lines)
  vim.bo[buffer].modifiable = false

  if not ok then
    return false, error
  end

  return true
end

return M
