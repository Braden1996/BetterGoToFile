local source = debug.getinfo(1, "S").source:sub(2)
local neovim_root = vim.fs.dirname(vim.fs.dirname(vim.fs.normalize(source)))

vim.env.NVIM_LOG_FILE = vim.fs.joinpath(vim.fn.tempname(), "nvim.log")
vim.opt.runtimepath:prepend(neovim_root)
vim.opt.shadafile = "NONE"
vim.o.columns = 120
vim.o.lines = 40
vim.o.swapfile = false

vim.cmd("runtime plugin/better-go-to-file.lua")
