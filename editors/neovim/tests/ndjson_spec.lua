local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local Decoder = require("better_go_to_file.ndjson").Decoder

return {
  ["decodes fragmented UTF-8 and coalesced CRLF records"] = function()
    local values = {}
    local errors = {}
    local decoder = Decoder.new({
      max_line_bytes = 1024,
      on_error = function(error)
        table.insert(errors, error)
      end,
      on_value = function(value)
        table.insert(values, value)
      end,
    })
    local first = vim.json.encode({ id = 1, text = "café" }) .. "\r\n"

    for index = 1, #first do
      decoder:feed(first:sub(index, index))
    end

    decoder:feed(vim.json.encode({ id = 2 }) .. "\n" .. vim.json.encode({ id = 3 }) .. "\n")

    test.assert_equal({}, errors)
    test.assert_equal({
      { id = 1, text = "café" },
      { id = 2 },
      { id = 3 },
    }, values)
  end,

  ["rejects malformed and oversized records then resynchronizes"] = function()
    local values = {}
    local errors = {}
    local decoder = Decoder.new({
      max_line_bytes = 20,
      on_error = function(error)
        table.insert(errors, error)
      end,
      on_value = function(value)
        table.insert(values, value)
      end,
    })

    decoder:feed("{bad}\n")
    decoder:feed(string.rep("x", 25))
    decoder:feed("discarded\n")
    decoder:feed('{"ok":true}\n')

    test.assert_equal(2, #errors)
    test.assert_equal({ { ok = true } }, values)
  end,
}
