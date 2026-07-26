local M = {}

local function inspect(value)
  return vim.inspect(value)
end

function M.assert_equal(expected, actual, message)
  if not vim.deep_equal(expected, actual) then
    error(
      ("%s\nexpected: %s\nactual:   %s"):format(
        message or "values differ",
        inspect(expected),
        inspect(actual)
      ),
      2
    )
  end
end

function M.assert_true(value, message)
  if not value then
    error(message or "expected a truthy value", 2)
  end
end

function M.assert_match(pattern, value, message)
  if type(value) ~= "string" or not value:match(pattern) then
    error(message or ("expected %s to match %s"):format(inspect(value), pattern), 2)
  end
end

function M.wait(predicate, timeout_ms, message)
  local completed = vim.wait(timeout_ms or 5000, predicate, 10)

  if not completed then
    error(message or "timed out waiting for asynchronous operation", 2)
  end
end

function M.temp_directory()
  local path = vim.fn.tempname()

  vim.fn.mkdir(path, "p")

  return path
end

function M.write(path, lines)
  vim.fn.mkdir(vim.fs.dirname(path), "p")
  local result = vim.fn.writefile(lines, path)

  if result ~= 0 then
    error(("Unable to write test file: %s"):format(path))
  end
end

function M.remove_directory(path)
  if path and path ~= "" and vim.fn.isdirectory(path) == 1 then
    vim.fn.delete(path, "rf")
  end
end

return M
