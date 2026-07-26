if vim.g.loaded_better_go_to_file == 1 then
  return
end

vim.g.loaded_better_go_to_file = 1

vim.api.nvim_create_user_command("BetterGoToFile", function(command)
  require("better_go_to_file").open({
    query = command.args,
  })
end, {
  desc = "Open Better Go To File",
  nargs = "*",
})

vim.api.nvim_create_user_command("BetterGoToFileReindex", function()
  require("better_go_to_file").reindex()
end, {
  desc = "Rebuild the Better Go To File workspace index",
})

vim.keymap.set("n", "<Plug>(BetterGoToFile)", function()
  require("better_go_to_file").open()
end, {
  desc = "Better Go To File",
  silent = true,
})
