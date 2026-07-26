local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local plugin = require("better_go_to_file")

return {
  ["bounds root clients with least-recently-used eviction"] = function()
    local client_module = require("better_go_to_file.client")
    local original_new = client_module.Client.new
    local directories = {}
    local stopped = {}
    local current_root

    local ok, error = xpcall(function()
      client_module.Client.new = function(options)
        local root_path = options.roots[1].path

        return {
          refresh = function(_, callback)
            callback(nil, {
              fileCount = 0,
            })
          end,
          stop = function()
            stopped[root_path] = true
          end,
        }
      end

      for index = 1, 5 do
        directories[index] = test.temp_directory()
      end

      plugin.setup({
        roots = function()
          return { current_root }
        end,
        state_directory = vim.fs.joinpath(directories[1], ".state"),
      })

      for index = 1, 4 do
        current_root = directories[index]
        plugin.reindex()
      end

      current_root = directories[1]
      plugin.reindex()
      current_root = directories[5]
      plugin.reindex()

      local client_count = 0

      for _ in pairs(plugin._state().clients) do
        client_count = client_count + 1
      end

      test.assert_equal(4, client_count)
      test.assert_true(stopped[(vim.uv or vim.loop).fs_realpath(directories[2])])
      test.assert_equal(nil, stopped[(vim.uv or vim.loop).fs_realpath(directories[1])])
    end, debug.traceback)

    plugin.setup()
    client_module.Client.new = original_new

    for _, directory in ipairs(directories) do
      test.remove_directory(directory)
    end

    if not ok then
      error(error)
    end
  end,

  ["registers commands and refreshes matching clients after writes"] = function()
    test.assert_equal(2, vim.fn.exists(":BetterGoToFile"))
    test.assert_equal(2, vim.fn.exists(":BetterGoToFileReindex"))
    test.assert_true(vim.fn.maparg("<Plug>(BetterGoToFile)", "n") ~= "")

    local directory = test.temp_directory()
    local path = vim.fs.joinpath(directory, "written.lua")

    test.write(path, { "return true" })
    plugin.setup({
      keymaps = {
        open = "<F6>",
      },
      roots = { directory },
      state_directory = vim.fs.joinpath(directory, ".state"),
    })
    test.assert_true(vim.fn.maparg("<F6>", "n") ~= "")

    local refresh_count = 0
    local stopped = false
    local state = plugin._state()
    local normalized_directory = (vim.uv or vim.loop).fs_realpath(directory)

    state.clients.fake = {
      client = {
        request_refresh = function()
          refresh_count = refresh_count + 1
        end,
        stop = function()
          stopped = true
        end,
      },
      roots = {
        {
          name = "fixture",
          path = normalized_directory,
        },
      },
    }

    local buffer = vim.fn.bufadd(path)

    vim.fn.bufload(buffer)
    vim.api.nvim_exec_autocmds("BufWritePost", {
      buffer = buffer,
    })
    test.assert_equal(1, refresh_count)

    plugin.setup({
      roots = { directory },
      state_directory = vim.fs.joinpath(directory, ".state"),
    })
    test.assert_true(stopped)
    test.assert_equal("", vim.fn.maparg("<F6>", "n"))
    test.remove_directory(directory)
  end,
}
