local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local navigation = require("better_go_to_file.navigation")

return {
  ["opens safely in edit, split, vsplit, and tab modes with line targets"] = function()
    local directory = test.temp_directory()
    local path = vim.fs.joinpath(directory, "spaces [and] ünicode.lua")

    test.write(path, { "first", "aéz", "third" })
    vim.cmd("tabonly!")
    vim.cmd("only!")
    vim.cmd("enew!")

    local origin = vim.api.nvim_get_current_win()
    local opened = navigation.open(path, {
      mode = "edit",
      navigation = {
        column = 3,
        kind = "line",
        line = 2,
      },
      origin_window = origin,
    })

    test.assert_true(opened)
    test.assert_equal((vim.uv or vim.loop).fs_realpath(path), vim.api.nvim_buf_get_name(0))
    test.assert_equal({ 2, 3 }, vim.api.nvim_win_get_cursor(0))

    local window_count = #vim.api.nvim_tabpage_list_wins(0)

    test.assert_true(navigation.open(path, {
      mode = "split",
      origin_window = vim.api.nvim_get_current_win(),
    }))
    test.assert_equal(window_count + 1, #vim.api.nvim_tabpage_list_wins(0))

    window_count = #vim.api.nvim_tabpage_list_wins(0)
    test.assert_true(navigation.open(path, {
      mode = "vsplit",
      origin_window = vim.api.nvim_get_current_win(),
    }))
    test.assert_equal(window_count + 1, #vim.api.nvim_tabpage_list_wins(0))

    local tab_count = #vim.api.nvim_list_tabpages()

    test.assert_true(navigation.open(path, {
      mode = "tab",
      origin_window = vim.api.nvim_get_current_win(),
    }))
    test.assert_equal(tab_count + 1, #vim.api.nvim_list_tabpages())

    local missing, error = navigation.open(vim.fs.joinpath(directory, "missing.lua"), {})

    test.assert_equal(false, missing)
    test.assert_match("no longer exists", error)
    vim.cmd("tabonly!")
    vim.cmd("only!")
    test.remove_directory(directory)
  end,
}
