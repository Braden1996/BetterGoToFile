local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local config = require("better_go_to_file.config").resolve({
  ui = {
    height = 0.3,
    width = 0.6,
  },
})
local Picker = require("better_go_to_file.picker").Picker

local FakeClient = {}
FakeClient.__index = FakeClient

function FakeClient.new()
  return setmetatable({
    cancelled = {},
    next_id = 1,
    next_revision_value = 0,
    requests = {},
    selections = {},
  }, FakeClient)
end

function FakeClient:next_revision()
  local revision = self.next_revision_value

  self.next_revision_value = revision + 1
  return revision
end

function FakeClient:search(parameters, callback)
  local id = self.next_id

  self.next_id = id + 1
  table.insert(self.requests, {
    callback = callback,
    id = id,
    parameters = parameters,
  })

  return id
end

function FakeClient:respond(request, response)
  request.callback(nil, vim.tbl_extend("force", {
    durationMs = 0,
    id = request.id,
    indexRevision = 1,
    items = {},
    query = request.parameters.query,
    rawQuery = request.parameters.query,
    revision = request.parameters.revision,
    type = "results",
  }, response or {}), request.id)
end

function FakeClient:cancel_search(id)
  table.insert(self.cancelled, id)
end

function FakeClient:select(parameters, callback)
  table.insert(self.selections, parameters)

  if callback then
    callback(nil, { type = "selected" })
  end
end

local function result_item(name, path)
  return {
    absolutePath = path or ("/tmp/" .. name),
    basename = name,
    directory = "src",
    identityPath = "root:" .. name,
    relativePath = "src/" .. name,
  }
end

return {
  ["publishes only the current request once and preserves rows while pending"] = function()
    vim.cmd("enew!")

    local client = FakeClient.new()
    local picker = Picker.new({
      client = client,
      config = config,
    })

    picker:open()

    local initial = client.requests[1]
    local state = picker:debug_state()
    local changes = 0
    local result_window = vim.fn.bufwinid(state.result_buffer)

    test.assert_true(result_window > 0)
    test.assert_equal(false, vim.api.nvim_win_get_config(result_window).focusable)

    vim.api.nvim_buf_attach(state.result_buffer, false, {
      on_lines = function()
        changes = changes + 1
      end,
    })
    client:respond(initial, {
      items = { result_item("alpha.ts") },
    })
    test.wait(function()
      return picker:debug_state().publication_count == 1
    end)
    test.assert_equal(1, changes)
    test.assert_equal({ "alpha.ts  src" }, vim.api.nvim_buf_get_lines(
      state.result_buffer,
      0,
      -1,
      false
    ))

    client:respond(initial, {
      items = { result_item("duplicate.ts") },
    })
    vim.wait(30)
    test.assert_equal(1, changes)

    picker:set_query("beta")

    local current = client.requests[2]

    test.assert_equal({ "alpha.ts  src" }, vim.api.nvim_buf_get_lines(
      state.result_buffer,
      0,
      -1,
      false
    ))
    client:respond(initial, {
      items = { result_item("stale.ts") },
    })
    client:respond(current, {
      rawQuery = "wrong",
      items = { result_item("wrong.ts") },
    })
    vim.wait(30)
    test.assert_equal(1, changes)

    client:respond(current, {
      items = { result_item("beta.ts") },
    })
    test.wait(function()
      return picker:debug_state().publication_count == 2
    end)
    test.assert_equal(2, changes)
    test.assert_equal({ "beta.ts  src" }, vim.api.nvim_buf_get_lines(
      state.result_buffer,
      0,
      -1,
      false
    ))

    picker:set_query("beta")
    test.assert_equal(2, #client.requests)
    picker:close()
  end,

  ["restores the editable prompt after a pending acceptance fails"] = function()
    vim.cmd("enew!")

    local origin_window = vim.api.nvim_get_current_win()
    local client = FakeClient.new()
    local picker = Picker.new({
      client = client,
      config = config,
    })

    picker:open({ query = "broken" })

    local state = picker:debug_state()
    local prompt_window = vim.fn.bufwinid(state.prompt_buffer)

    picker:accept("edit")
    test.assert_equal(false, vim.bo[state.prompt_buffer].modifiable)
    vim.api.nvim_set_current_win(origin_window)
    client.requests[1].callback("engine failed", nil, client.requests[1].id)
    test.wait(function()
      return picker:debug_state().publication_count == 1
    end)
    test.assert_equal(true, vim.bo[state.prompt_buffer].modifiable)
    test.assert_equal(prompt_window, vim.api.nvim_get_current_win())
    picker:close()
  end,

  ["keeps revisions monotonic across picker reopen and drops closed responses"] = function()
    vim.cmd("enew!")

    local client = FakeClient.new()
    local first = Picker.new({
      client = client,
      config = config,
    })

    first:open()

    local old_request = client.requests[1]

    first:close()

    local second = Picker.new({
      client = client,
      config = config,
    })

    second:open()

    local new_request = client.requests[2]

    test.assert_equal(0, old_request.parameters.revision)
    test.assert_equal(1, new_request.parameters.revision)
    client:respond(old_request, {
      items = { result_item("old.ts") },
    })
    vim.wait(30)
    test.assert_equal(0, second:debug_state().publication_count)
    client:respond(new_request, {
      items = { result_item("new.ts") },
    })
    test.wait(function()
      return second:debug_state().publication_count == 1
    end)
    second:close()
  end,

  ["keeps Neovim prompt chrome out of search revisions"] = function()
    vim.cmd("enew!")

    local client = FakeClient.new()
    local picker = Picker.new({
      client = client,
      config = config,
    })

    picker:open()

    local state = picker:debug_state()

    vim.bo[state.prompt_buffer].modifiable = true
    vim.api.nvim_buf_set_lines(
      state.prompt_buffer,
      0,
      -1,
      false,
      { config.ui.prompt .. "queryCompiler" }
    )
    picker:_on_prompt_changed()

    test.assert_equal(2, #client.requests)
    test.assert_equal("queryCompiler", client.requests[2].parameters.query)
    picker:close()
  end,

  ["accept waits for the current result and records its parsed query"] = function()
    vim.cmd("enew!")

    local directory = test.temp_directory()
    local path = vim.fs.joinpath(directory, "file with ünicode.lua")

    test.write(path, { "first", "aéz", "third" })

    local client = FakeClient.new()
    local picker = Picker.new({
      client = client,
      config = config,
    })

    picker:open({ query = "unicode:2:3" })
    picker:accept("edit")

    local request = client.requests[1]

    test.assert_equal(0, #client.selections)
    client:respond(request, {
      items = { result_item("file with ünicode.lua", path) },
      navigation = {
        column = 3,
        kind = "line",
        line = 2,
      },
      query = "unicode",
    })
    test.wait(function()
      return #client.selections == 1
    end)
    test.assert_equal("unicode", client.selections[1].query)
    test.assert_equal((vim.uv or vim.loop).fs_realpath(path), vim.api.nvim_buf_get_name(0))
    test.assert_equal({ 2, 3 }, vim.api.nvim_win_get_cursor(0))
    test.remove_directory(directory)
  end,
}
