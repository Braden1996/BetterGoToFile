local navigation = require("better_go_to_file.navigation")
local publication_module = require("better_go_to_file.publication")
local render = require("better_go_to_file.render")
local roots_module = require("better_go_to_file.roots")

local Picker = {}
Picker.__index = Picker

local next_picker_id = 1

local function clamp(value, minimum, maximum)
  return math.max(minimum, math.min(value, maximum))
end

local function context_snapshot(origin_buffer)
  local active_path = vim.api.nvim_buf_is_valid(origin_buffer)
      and vim.api.nvim_buf_get_name(origin_buffer)
    or ""
  local open_paths = {}
  local seen = {}

  for _, buffer in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buffer) and vim.bo[buffer].buftype == "" then
      local path = vim.api.nvim_buf_get_name(buffer)

      if path ~= "" and #path <= 32768 then
        path = vim.fs.normalize(vim.fn.fnamemodify(path, ":p"))

        if not seen[path] then
          seen[path] = true
          table.insert(open_paths, path)
        end
      end
    end
  end

  table.sort(open_paths)

  for index = #open_paths, 2049, -1 do
    open_paths[index] = nil
  end

  return {
    active_path = active_path ~= "" and #active_path <= 32768
        and vim.fs.normalize(vim.fn.fnamemodify(active_path, ":p"))
      or nil,
    open_paths = open_paths,
  }
end

local function layout(config)
  local columns = math.max(1, vim.o.columns)
  local lines = math.max(1, vim.o.lines - vim.o.cmdheight)
  local width = clamp(math.floor(columns * config.ui.width), 1, math.max(1, columns - 4))
  local result_height = clamp(
    math.floor(lines * config.ui.height),
    1,
    math.max(1, lines - 7)
  )
  local total_height = result_height + 5
  local row = math.max(0, math.floor((lines - total_height) / 2))
  local column = math.max(0, math.floor((columns - width - 2) / 2))

  return {
    column = column,
    result_height = result_height,
    result_row = row + 3,
    row = row,
    width = width,
  }
end

local function float_config(config, position, is_prompt)
  local result = {
    border = config.ui.border,
    col = position.column,
    height = is_prompt and 1 or position.result_height,
    focusable = is_prompt,
    relative = "editor",
    row = is_prompt and position.row or position.result_row,
    style = "minimal",
    width = position.width,
    zindex = is_prompt and 51 or 50,
  }

  if is_prompt and config.ui.border ~= "none" then
    result.title = " Better Go To File "
    result.title_pos = "center"
  end

  return result
end

local function create_buffer(filetype, modifiable)
  local buffer = vim.api.nvim_create_buf(false, true)

  vim.bo[buffer].bufhidden = "wipe"
  vim.bo[buffer].buftype = "nofile"
  vim.bo[buffer].filetype = filetype
  vim.bo[buffer].modifiable = modifiable
  vim.bo[buffer].swapfile = false

  return buffer
end

local function notify_error(message)
  vim.notify(("Better Go To File: %s"):format(message), vim.log.levels.ERROR)
end

local function read_prompt_query(buffer, prompt)
  local line = vim.api.nvim_buf_get_lines(buffer, 0, 1, false)[1] or ""

  -- Neovim prompt buffers expose the visual prompt as part of the buffer
  -- line during interactive editing. It is editor chrome, not user input,
  -- and must never enter ranking or query-learning state.
  if prompt ~= "" and line:sub(1, #prompt) == prompt then
    return line:sub(#prompt + 1)
  end

  return line
end

function Picker.new(options)
  local id = next_picker_id

  next_picker_id = id + 1

  local self = setmetatable({
    accept_when_ready = nil,
    augroup = nil,
    client = options.client,
    closed = false,
    config = options.config,
    context = nil,
    current_request_id = nil,
    id = id,
    items = {},
    origin_buffer = nil,
    origin_window = nil,
    on_close = options.on_close,
    prompt_buffer = nil,
    prompt_window = nil,
    publication = publication_module.Publication.new(),
    publication_count = 0,
    published_navigation = nil,
    published_query = nil,
    request_token = 0,
    result_buffer = nil,
    result_window = nil,
    selected_index = 0,
  }, Picker)

  return self
end

function Picker:open(options)
  options = options or {}

  if not self.closed and self.prompt_window and vim.api.nvim_win_is_valid(self.prompt_window) then
    vim.api.nvim_set_current_win(self.prompt_window)
    return
  end

  self.closed = false
  self.origin_window = vim.api.nvim_get_current_win()
  self.origin_buffer = vim.api.nvim_get_current_buf()
  self.context = context_snapshot(self.origin_buffer)
  self.prompt_buffer = create_buffer("better-go-to-file-prompt", true)
  self.result_buffer = create_buffer("better-go-to-file-results", false)

  vim.bo[self.prompt_buffer].buftype = "prompt"
  vim.fn.prompt_setprompt(self.prompt_buffer, self.config.ui.prompt)

  local position = layout(self.config)

  self.result_window = vim.api.nvim_open_win(
    self.result_buffer,
    false,
    float_config(self.config, position, false)
  )
  self.prompt_window = vim.api.nvim_open_win(
    self.prompt_buffer,
    true,
    float_config(self.config, position, true)
  )
  vim.wo[self.prompt_window].winhighlight = "Normal:NormalFloat,FloatBorder:FloatBorder"
  vim.wo[self.result_window].cursorline = true
  vim.wo[self.result_window].number = false
  vim.wo[self.result_window].relativenumber = false
  vim.wo[self.result_window].signcolumn = "no"
  vim.wo[self.result_window].wrap = false
  vim.wo[self.result_window].winhighlight =
    "Normal:NormalFloat,FloatBorder:FloatBorder,CursorLine:Visual"

  local initial_query = options.query or ""

  vim.api.nvim_buf_set_lines(self.prompt_buffer, 0, -1, false, { initial_query })
  self:_install_events()
  self:_install_mappings()
  self:_request_query(initial_query)
  vim.cmd("startinsert!")
end

function Picker:focus()
  if self.prompt_window and vim.api.nvim_win_is_valid(self.prompt_window) then
    vim.api.nvim_set_current_win(self.prompt_window)
    vim.cmd("startinsert!")
  end
end

function Picker:set_query(value)
  if self.closed or not self.prompt_buffer or not vim.api.nvim_buf_is_valid(self.prompt_buffer) then
    return
  end

  vim.bo[self.prompt_buffer].modifiable = true
  vim.api.nvim_buf_set_lines(self.prompt_buffer, 0, -1, false, { value })
  self:_on_prompt_changed()
end

function Picker:move_selection(delta)
  if self.closed or #self.items == 0 then
    return
  end

  self.selected_index = ((self.selected_index - 1 + delta) % #self.items) + 1
  self:_sync_selection()
end

function Picker:accept(mode)
  if self.closed then
    return
  end

  if self.publication.published_revision ~= self.publication.current_revision then
    self.accept_when_ready = mode or "edit"

    if self.prompt_buffer and vim.api.nvim_buf_is_valid(self.prompt_buffer) then
      vim.bo[self.prompt_buffer].modifiable = false
    end

    vim.cmd("stopinsert")
    self:_set_busy(true)
    return
  end

  self:_open_selected(mode or "edit")
end

function Picker:close(options)
  options = options or {}

  if self.closed then
    return
  end

  self.closed = true
  self.request_token = self.request_token + 1
  self.client:cancel_search(self.current_request_id)
  pcall(vim.cmd, "stopinsert")

  if self.augroup then
    pcall(vim.api.nvim_del_augroup_by_id, self.augroup)
    self.augroup = nil
  end

  local prompt_window = self.prompt_window
  local result_window = self.result_window

  self.prompt_window = nil
  self.result_window = nil

  if prompt_window and vim.api.nvim_win_is_valid(prompt_window) then
    pcall(vim.api.nvim_win_close, prompt_window, true)
  end

  if result_window and vim.api.nvim_win_is_valid(result_window) then
    pcall(vim.api.nvim_win_close, result_window, true)
  end

  if
    options.restore ~= false
    and self.origin_window
    and vim.api.nvim_win_is_valid(self.origin_window)
  then
    pcall(vim.api.nvim_set_current_win, self.origin_window)
  end

  if self.on_close then
    self.on_close(self)
  end
end

function Picker:debug_state()
  return {
    closed = self.closed,
    current_request_id = self.current_request_id,
    current_revision = self.publication.current_revision,
    items = vim.deepcopy(self.items),
    prompt_buffer = self.prompt_buffer,
    publication_count = self.publication_count,
    published_revision = self.publication.published_revision,
    result_buffer = self.result_buffer,
    selected_index = self.selected_index,
  }
end

function Picker:_request_query(query)
  local revision = self.client:next_revision()

  if not self.publication:begin_input(query, revision) then
    return
  end

  self.accept_when_ready = nil
  self.request_token = self.request_token + 1

  if vim.fn.strchars(query) > 4096 then
    self.current_request_id = nil
    self:_set_busy(true)
    vim.schedule(function()
      if not self.closed then
        self:_publish_error(revision, "Queries are limited to 4096 characters")
      end
    end)
    return
  end

  local token = self.request_token

  self:_set_busy(true)

  local request_id = self.client:search({
    activePath = self.context.active_path,
    openPaths = self.context.open_paths,
    query = query,
    revision = revision,
  }, function(error, response, response_id)
    vim.schedule(function()
      if self.closed or token ~= self.request_token then
        return
      end

      if response_id ~= self.current_request_id then
        return
      end

      if error then
        self:_publish_error(revision, error)
        return
      end

      self:_publish_results(revision, query, response)
    end)
  end)

  self.current_request_id = request_id
end

function Picker:_publish_results(revision, raw_query, response)
  if
    type(response) ~= "table"
    or response.type ~= "results"
    or response.id ~= self.current_request_id
    or response.revision ~= revision
    or response.rawQuery ~= raw_query
    or self.publication.last_input ~= raw_query
    or not self.publication:can_publish(revision)
  then
    return
  end

  local items = type(response.items) == "table" and response.items or {}
  local lines = render.prepare(items)
  local published, error = render.publish(self.result_buffer, lines)

  if not published then
    notify_error(tostring(error))
    return
  end

  if not self.publication:try_publish(revision) then
    return
  end

  self.items = items
  self.published_navigation = response.navigation
  self.published_query = response.query
  self.publication_count = self.publication_count + 1
  self.selected_index = #items > 0 and 1 or 0
  self:_sync_selection()
  self:_set_busy(false)

  local pending_accept = self.accept_when_ready

  self.accept_when_ready = nil

  if pending_accept and #items > 0 then
    self:_open_selected(pending_accept)
  elseif pending_accept and self.prompt_buffer and vim.api.nvim_buf_is_valid(self.prompt_buffer) then
    vim.bo[self.prompt_buffer].modifiable = true
    self:focus()
  end
end

function Picker:_publish_error(revision, message)
  if not self.publication:can_publish(revision) then
    return
  end

  local line = ("Search failed: %s"):format(tostring(message):gsub("[%z\1-\31\127]", " "))
  local published = render.publish(self.result_buffer, { line })

  if not published or not self.publication:try_publish(revision) then
    return
  end

  self.items = {}
  self.publication_count = self.publication_count + 1
  self.selected_index = 0
  local pending_accept = self.accept_when_ready

  self.accept_when_ready = nil
  self:_set_busy(false)

  if self.prompt_buffer and vim.api.nvim_buf_is_valid(self.prompt_buffer) then
    vim.bo[self.prompt_buffer].modifiable = true

    if pending_accept then
      self:focus()
    end
  end
end

function Picker:_open_selected(mode)
  if
    self.publication.published_revision ~= self.publication.current_revision
    or self.selected_index < 1
  then
    return
  end

  local item = self.items[self.selected_index]

  if not item or type(item.absolutePath) ~= "string" then
    return
  end

  if self.client.roots and not roots_module.contains(self.client.roots, item.absolutePath) then
    notify_error("The engine returned a file outside the configured workspace roots")
    return
  end

  local revision = self.publication.published_revision
  local query = self.published_query or ""
  local navigation_target = self.published_navigation
  local origin_window = self.origin_window

  self:close({ restore = false })

  local opened, result = navigation.open(item.absolutePath, {
    mode = mode,
    navigation = navigation_target,
    origin_window = origin_window,
  })

  if not opened then
    notify_error(result)
    return
  end

  self.client:select({
    identityPath = item.identityPath,
    query = query,
    revision = revision,
  }, function(error)
    if error then
      vim.schedule(function()
        vim.notify(
          ("Better Go To File could not record the selection: %s"):format(error),
          vim.log.levels.WARN
        )
      end)
    end
  end)
end

function Picker:_sync_selection()
  if
    not self.result_window
    or not vim.api.nvim_win_is_valid(self.result_window)
    or self.selected_index < 1
  then
    return
  end

  pcall(vim.api.nvim_win_set_cursor, self.result_window, { self.selected_index, 0 })
end

function Picker:_on_prompt_changed()
  if self.closed or not self.prompt_buffer or not vim.api.nvim_buf_is_valid(self.prompt_buffer) then
    return
  end

  local query = read_prompt_query(self.prompt_buffer, self.config.ui.prompt)

  if query == self.publication.last_input then
    return
  end

  self:_request_query(query)
end

function Picker:_set_busy(is_busy)
  if not self.prompt_buffer or not vim.api.nvim_buf_is_valid(self.prompt_buffer) then
    return
  end

  vim.b[self.prompt_buffer].better_go_to_file_busy = is_busy

  if
    self.prompt_window
    and vim.api.nvim_win_is_valid(self.prompt_window)
    and self.config.ui.border ~= "none"
  then
    pcall(vim.api.nvim_win_set_config, self.prompt_window, {
      title = is_busy and " Better Go To File — searching… " or " Better Go To File ",
      title_pos = "center",
    })
  end
end

function Picker:_install_events()
  self.augroup = vim.api.nvim_create_augroup(
    ("BetterGoToFilePicker%d"):format(self.id),
    { clear = true }
  )

  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
    buffer = self.prompt_buffer,
    callback = function()
      self:_on_prompt_changed()
    end,
    group = self.augroup,
  })
  vim.api.nvim_create_autocmd("VimResized", {
    callback = function()
      self:_resize()
    end,
    group = self.augroup,
  })
  vim.api.nvim_create_autocmd("WinClosed", {
    callback = function(event)
      local closed_window = tonumber(event.match)

      if closed_window == self.prompt_window or closed_window == self.result_window then
        self:close()
      end
    end,
    group = self.augroup,
  })
end

function Picker:_install_mappings()
  local options = {
    buffer = self.prompt_buffer,
    nowait = true,
    silent = true,
  }

  local mappings = {
    ["<C-c>"] = function()
      self:close()
    end,
    ["<C-n>"] = function()
      self:move_selection(1)
    end,
    ["<C-p>"] = function()
      self:move_selection(-1)
    end,
    ["<C-s>"] = function()
      self:accept("split")
    end,
    ["<C-t>"] = function()
      self:accept("tab")
    end,
    ["<C-v>"] = function()
      self:accept("vsplit")
    end,
    ["<CR>"] = function()
      self:accept("edit")
    end,
    ["<Down>"] = function()
      self:move_selection(1)
    end,
    ["<Esc>"] = function()
      self:close()
    end,
    ["<PageDown>"] = function()
      self:move_selection(10)
    end,
    ["<PageUp>"] = function()
      self:move_selection(-10)
    end,
    ["<Up>"] = function()
      self:move_selection(-1)
    end,
  }

  for lhs, callback in pairs(mappings) do
    vim.keymap.set({ "i", "n" }, lhs, callback, options)
  end
end

function Picker:_resize()
  if self.closed then
    return
  end

  local position = layout(self.config)

  if self.result_window and vim.api.nvim_win_is_valid(self.result_window) then
    pcall(
      vim.api.nvim_win_set_config,
      self.result_window,
      float_config(self.config, position, false)
    )
  end

  if self.prompt_window and vim.api.nvim_win_is_valid(self.prompt_window) then
    local prompt_config = float_config(self.config, position, true)

    if self.config.ui.border ~= "none" then
      prompt_config.title = vim.b[self.prompt_buffer].better_go_to_file_busy
          and " Better Go To File — searching… "
        or " Better Go To File "
    end

    pcall(vim.api.nvim_win_set_config, self.prompt_window, prompt_config)
  end
end

return {
  Picker = Picker,
}
