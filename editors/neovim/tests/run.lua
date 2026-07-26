local source = debug.getinfo(1, "S").source:sub(2)
local test_root = vim.fs.dirname(vim.fs.normalize(source))

vim.g.better_go_to_file_test_root = test_root

local files = {
  "ndjson_spec.lua",
  "publication_spec.lua",
  "picker_spec.lua",
  "navigation_spec.lua",
  "init_spec.lua",
  "client_integration_spec.lua",
}
local failures = {}
local passed = 0

for _, file in ipairs(files) do
  local path = vim.fs.joinpath(test_root, file)
  local loaded, tests_or_error = pcall(dofile, path)

  if not loaded then
    table.insert(failures, ("%s failed to load:\n%s"):format(file, tests_or_error))
  else
    local names = vim.tbl_keys(tests_or_error)

    table.sort(names)

    for _, name in ipairs(names) do
      local ok, error = xpcall(tests_or_error[name], debug.traceback)

      if ok then
        passed = passed + 1
        print(("ok - %s - %s"):format(file, name))
      else
        table.insert(failures, ("%s - %s:\n%s"):format(file, name, error))
        print(("not ok - %s - %s"):format(file, name))
      end
    end
  end
end

if #failures > 0 then
  print(("\n%d passed, %d failed"):format(passed, #failures))

  for _, failure in ipairs(failures) do
    print("\n" .. failure)
  end

  vim.cmd("cquit 1")
else
  print(("\n%d passed, 0 failed"):format(passed))
  vim.cmd("qa!")
end
