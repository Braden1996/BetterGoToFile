local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local Publication = require("better_go_to_file.publication").Publication

return {
  ["publishes at most once for each externally allocated revision"] = function()
    local publication = Publication.new()

    test.assert_equal(0, publication:begin_input("", 0))
    test.assert_equal(nil, publication:begin_input("", 1))
    test.assert_true(publication:try_publish(0))
    test.assert_equal(false, publication:try_publish(0))
    test.assert_equal(1, publication:begin_input("a", 1))
    test.assert_equal(false, publication:try_publish(0))
    test.assert_true(publication:try_publish(1))
    test.assert_equal(false, publication:try_publish(1))
  end,
}
