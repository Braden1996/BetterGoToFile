local config_module = require("better_go_to_file.config")
local ndjson = require("better_go_to_file.ndjson")

local Client = {}
Client.__index = Client

local PROTOCOL_VERSION = 1
local STDERR_LIMIT_BYTES = 64 * 1024
local FORCE_KILL_DELAY_MS = 500

local function schedule(callback)
  if vim.in_fast_event() then
    vim.schedule(callback)
  else
    callback()
  end
end

local function stop_timer(timer)
  if not timer then
    return
  end

  if not timer:is_closing() then
    timer:stop()
    timer:close()
  end
end

local function plugin_root()
  local source = debug.getinfo(1, "S").source

  if source:sub(1, 1) == "@" then
    source = source:sub(2)
  end

  return vim.fs.dirname(vim.fs.dirname(vim.fs.dirname(vim.fs.normalize(source))))
end

local function executable_path(command)
  local path = vim.fn.exepath(command)

  return path ~= "" and path or nil
end

local function validate_argv(argv)
  if type(argv) ~= "table" or #argv == 0 then
    error("Better Go To File engine command must be a non-empty argv table")
  end

  local result = {}

  for index, argument in ipairs(argv) do
    if type(argument) ~= "string" or argument == "" then
      error(("Better Go To File engine command argument %d is invalid"):format(index))
    end

    result[index] = argument
  end

  return result
end

function Client.resolve_command(config)
  local configured = config.engine.command

  if type(configured) == "function" then
    configured = configured()
  end

  if configured then
    return validate_argv(configured)
  end

  local nvim_root = plugin_root()
  local executable_name = (vim.uv or vim.loop).os_uname().sysname == "Windows_NT"
      and "bgf-engine.exe"
    or "bgf-engine"
  local bundled_executable = vim.fs.joinpath(nvim_root, "bin", executable_name)

  if vim.fn.executable(bundled_executable) == 1 then
    return { bundled_executable }
  end

  local javascript_runtime = executable_path("node") or executable_path("bun")
  local bundled_javascript = vim.fs.joinpath(nvim_root, "bin", "bgf-engine.js")

  if javascript_runtime and vim.fn.filereadable(bundled_javascript) == 1 then
    return { javascript_runtime, bundled_javascript }
  end

  local repository_root = vim.fs.dirname(vim.fs.dirname(nvim_root))
  local development_entry = vim.fs.joinpath(
    repository_root,
    "src",
    "sidecar",
    "bgf-engine.ts"
  )
  local bun = executable_path("bun")

  if bun and vim.fn.filereadable(development_entry) == 1 then
    return { bun, "run", development_entry }
  end

  error(
    "Unable to find the Better Go To File engine. Configure engine.command as an argv table."
  )
end

function Client.new(options)
  local self = setmetatable({
    command = Client.resolve_command(options.config),
    config = options.config,
    dead_reason = nil,
    decoder = nil,
    generation = 0,
    handle = nil,
    handling_exit = false,
    initialized = false,
    initializing = false,
    kill_timer = nil,
    next_id = 1,
    next_revision_value = 0,
    pending = {},
    ready_waiters = {},
    refresh_timer = nil,
    restart_on_exit = false,
    roots = options.roots,
    pending_search = nil,
    state_directory = options.state_directory,
    status = "idle",
    stderr = "",
    stopping = false,
  }, Client)

  return self
end

function Client:next_revision()
  local revision = self.next_revision_value

  self.next_revision_value = revision + 1

  return revision
end

function Client:is_ready()
  return self.initialized and self.handle ~= nil
end

function Client:status_snapshot()
  return {
    command = vim.deepcopy(self.command),
    dead_reason = self.dead_reason,
    initialized = self.initialized,
    state_directory = self.state_directory,
    status = self.status,
    stderr = self.stderr,
  }
end

function Client:ensure_ready(callback)
  if self.stopping then
    callback("Better Go To File engine is stopping")
    return
  end

  if self:is_ready() then
    callback(nil)
    return
  end

  table.insert(self.ready_waiters, callback)

  if self.initializing then
    return
  end

  if self.handle or self.handling_exit then
    self.restart_on_exit = true
    return
  end

  self:_start()
end

function Client:search(parameters, callback)
  local id = self:_allocate_id()

  self:_discard_search()
  self.pending_search = {
    callback = callback,
    id = id,
    parameters = parameters,
  }

  self:ensure_ready(function(error)
    local search = self.pending_search

    if not search or search.id ~= id then
      return
    end

    if error then
      self.pending_search = nil
      callback(error, nil, id)
      return
    end

    self:_send_with_id(
      id,
      vim.tbl_extend("force", {
        type = "search",
      }, parameters),
      self.config.engine.request_timeout_ms,
      function(request_error, response)
        if not self.pending_search or self.pending_search.id ~= id then
          return
        end

        self.pending_search = nil
        callback(request_error, response, id)
      end
    )
  end)

  return id
end

function Client:cancel_search(id)
  if self.pending_search and (id == nil or self.pending_search.id == id) then
    self:_discard_search()
  end
end

function Client:select(parameters, callback)
  return self:_when_ready_request(
    vim.tbl_extend("force", { type = "select" }, parameters),
    self.config.engine.request_timeout_ms,
    callback
  )
end

function Client:refresh(callback)
  return self:_when_ready_request(
    { type = "refresh" },
    self.config.engine.startup_timeout_ms,
    callback
  )
end

function Client:request_refresh()
  if self.stopping then
    return
  end

  stop_timer(self.refresh_timer)

  local timer = (vim.uv or vim.loop).new_timer()

  self.refresh_timer = timer
  timer:start(
    120,
    0,
    vim.schedule_wrap(function()
      if self.refresh_timer == timer then
        self.refresh_timer = nil
      end

      stop_timer(timer)
      self:refresh(function() end)
    end)
  )
end

function Client:stop(options)
  options = options or {}

  if self.stopping then
    return
  end

  self.stopping = true
  self.status = "stopping"
  stop_timer(self.refresh_timer)
  self.refresh_timer = nil
  self:_discard_search()

  if not self.handle then
    self.status = "stopped"
    return
  end

  if not self.initialized or options.force then
    self:_kill()
    return
  end

  local id = self:_allocate_id()

  self:_send_with_id(
    id,
    { type = "shutdown" },
    math.min(self.config.engine.request_timeout_ms, 1000),
    function()
      local handle = self.handle

      if handle then
        pcall(handle.write, handle, nil)
        self:_arm_force_kill(handle, self.generation)
      end
    end
  )
end

function Client:_allocate_id()
  local id = self.next_id

  self.next_id = id + 1

  return id
end

function Client:_start()
  self.initializing = true
  self.initialized = false
  self.dead_reason = nil
  self.status = "starting"
  self.restart_on_exit = false
  self.generation = self.generation + 1

  local generation = self.generation
  local spawned_handle

  vim.fn.mkdir(self.state_directory, "p")
  self.decoder = ndjson.Decoder.new({
    max_line_bytes = self.config.engine.max_protocol_line_bytes,
    on_error = function(message)
      schedule(function()
        if generation == self.generation then
          self:_protocol_failure(message)
        end
      end)
    end,
    on_value = function(value)
      schedule(function()
        if generation == self.generation then
          self:_handle_response(value)
        end
      end)
    end,
  })

  local ok, handle_or_error = pcall(vim.system, self.command, {
    stdin = true,
    stdout = function(error, data)
      if generation ~= self.generation then
        return
      end

      if error then
        schedule(function()
          if generation == self.generation then
            self:_protocol_failure(("Engine stdout failed: %s"):format(error))
          end
        end)
        return
      end

      if data then
        self.decoder:feed(data)
      end
    end,
    stderr = function(_, data)
      if data then
        schedule(function()
          if generation == self.generation then
            self:_append_stderr(data)
          end
        end)
      end
    end,
    text = false,
  }, function(result)
    schedule(function()
      if generation == self.generation and spawned_handle == self.handle then
        self:_handle_exit(result, generation, spawned_handle)
      end
    end)
  end)

  if not ok then
    self:_handle_start_failure(tostring(handle_or_error))
    return
  end

  spawned_handle = handle_or_error
  self.handle = spawned_handle

  local id = self:_allocate_id()
  local workspace_folders = {}

  for _, root in ipairs(self.roots) do
    table.insert(workspace_folders, {
      name = root.name,
      path = root.path,
    })
  end

  self:_send_with_id(
    id,
    {
      config = config_module.to_engine_config(self.config),
      protocolVersion = PROTOCOL_VERSION,
      stateDirectory = self.state_directory,
      type = "initialize",
      workspaceFolders = workspace_folders,
    },
    self.config.engine.startup_timeout_ms,
    function(error, response)
      if
        self.stopping
        or generation ~= self.generation
        or spawned_handle ~= self.handle
      then
        return
      end

      if error then
        self:_handle_start_failure(error)
        return
      end

      if
        type(response) ~= "table"
        or response.type ~= "ready"
        or response.protocolVersion ~= PROTOCOL_VERSION
      then
        self:_handle_start_failure("Engine returned an invalid ready response")
        return
      end

      self.initialized = true
      self.initializing = false
      self.status = "ready"
      self:_resolve_ready_waiters(nil)
    end
  )
end

function Client:_when_ready_request(request, timeout_ms, callback)
  local id = self:_allocate_id()

  self:ensure_ready(function(error)
    if error then
      if callback then
        callback(error, nil, id)
      end
      return
    end

    self:_send_with_id(id, request, timeout_ms, function(request_error, response)
      if callback then
        callback(request_error, response, id)
      end
    end)
  end)

  return id
end

function Client:_send_with_id(id, request, timeout_ms, callback)
  if not self.handle then
    callback("Better Go To File engine is not running")
    return
  end

  request.id = id

  local timer = (vim.uv or vim.loop).new_timer()

  self.pending[id] = {
    callback = callback,
    timer = timer,
  }
  timer:start(
    timeout_ms,
    0,
    vim.schedule_wrap(function()
      local pending = self.pending[id]

      if not pending then
        return
      end

      self.pending[id] = nil
      stop_timer(pending.timer)
      callback(("Engine request %d timed out after %dms"):format(id, timeout_ms))
    end)
  )

  local ok, encoded = pcall(vim.json.encode, request)

  if not ok then
    self:_complete(id, ("Unable to encode engine request: %s"):format(encoded))
    return
  end

  local wrote, write_error = pcall(self.handle.write, self.handle, encoded .. "\n")

  if not wrote then
    self:_complete(id, ("Unable to write to engine: %s"):format(write_error))
  end
end

function Client:_handle_response(response)
  if type(response) ~= "table" then
    self:_protocol_failure("Engine response must be an object")
    return
  end

  local id = response.id

  if type(id) ~= "number" or id % 1 ~= 0 or id < 0 then
    if response.type == "error" then
      self:_append_stderr(response.message or "Engine returned an unscoped error")
      return
    end

    self:_protocol_failure("Engine response has no valid request id")
    return
  end

  if response.type == "error" then
    self:_complete(id, response.message or response.code or "Engine request failed", response)
  else
    self:_complete(id, nil, response)
  end
end

function Client:_complete(id, error, response)
  local pending = self.pending[id]

  if not pending then
    return
  end

  self.pending[id] = nil
  stop_timer(pending.timer)
  pending.callback(error, response)
end

function Client:_discard_search()
  local search = self.pending_search

  if not search then
    return
  end

  local pending = self.pending[search.id]

  if pending then
    self.pending[search.id] = nil
    stop_timer(pending.timer)
  end

  self.pending_search = nil
end

function Client:_protocol_failure(message)
  self.dead_reason = message
  self.initialized = false
  self.initializing = false
  self.status = "failed"
  self:_append_stderr(message)
  self:_kill()
  self:_fail_pending(message)
  self:_resolve_ready_waiters(message)
end

function Client:_handle_start_failure(message)
  self.dead_reason = message
  self.initialized = false
  self.initializing = false
  self.status = "failed"
  self:_kill()
  self:_resolve_ready_waiters(message)
end

function Client:_handle_exit(result, generation, handle)
  if generation ~= self.generation or handle ~= self.handle then
    return
  end

  local was_stopping = self.stopping
  local code = result and result.code or -1
  local signal = result and result.signal or 0
  local reason = ("Engine exited with code %s, signal %s"):format(code, signal)

  self.handling_exit = true
  stop_timer(self.kill_timer)
  self.kill_timer = nil
  self.generation = self.generation + 1
  self.handle = nil
  self.initialized = false
  self.initializing = false
  self.status = was_stopping and "stopped" or "failed"

  if not was_stopping then
    self.dead_reason = self.dead_reason or reason
  end

  self:_fail_pending(was_stopping and "Engine stopped" or reason)

  if was_stopping then
    self:_resolve_ready_waiters("Engine stopped")
  elseif not self.restart_on_exit then
    self:_resolve_ready_waiters(reason)
  end

  local should_restart = not was_stopping
    and self.restart_on_exit
    and #self.ready_waiters > 0

  self.restart_on_exit = false
  self.handling_exit = false

  if should_restart then
    self:_start()
  end
end

function Client:_resolve_ready_waiters(error)
  local waiters = self.ready_waiters

  self.ready_waiters = {}

  for _, waiter in ipairs(waiters) do
    waiter(error)
  end
end

function Client:_fail_pending(message)
  local pending_requests = self.pending
  local failed_search = self.pending_search

  self.pending = {}

  for _, pending in pairs(pending_requests) do
    stop_timer(pending.timer)
    pending.callback(message)
  end

  if self.pending_search == failed_search then
    self.pending_search = nil
  end
end

function Client:_append_stderr(data)
  self.stderr = self.stderr .. data

  if #self.stderr > STDERR_LIMIT_BYTES then
    self.stderr = self.stderr:sub(-STDERR_LIMIT_BYTES)
  end
end

function Client:_kill()
  local handle = self.handle

  if not handle then
    return
  end

  pcall(handle.kill, handle, 15)
  self:_arm_force_kill(handle, self.generation)
end

function Client:_arm_force_kill(handle, generation)
  stop_timer(self.kill_timer)

  local timer = (vim.uv or vim.loop).new_timer()

  self.kill_timer = timer
  timer:start(
    FORCE_KILL_DELAY_MS,
    0,
    vim.schedule_wrap(function()
      if self.kill_timer == timer then
        self.kill_timer = nil
      end

      stop_timer(timer)

      if generation == self.generation and handle == self.handle then
        pcall(handle.kill, handle, 9)
      end
    end)
  )
end

return {
  Client = Client,
}
