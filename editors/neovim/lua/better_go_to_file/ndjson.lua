local Decoder = {}
Decoder.__index = Decoder

function Decoder.new(options)
  options = options or {}

  return setmetatable({
    buffer = "",
    discarding = false,
    max_line_bytes = options.max_line_bytes or 16 * 1024 * 1024,
    on_error = options.on_error or function() end,
    on_value = assert(options.on_value, "NDJSON decoder requires on_value"),
  }, Decoder)
end

function Decoder:feed(chunk)
  if type(chunk) ~= "string" or chunk == "" then
    return
  end

  local input = self.buffer .. chunk

  self.buffer = ""

  while true do
    local newline = input:find("\n", 1, true)

    if not newline then
      if self.discarding then
        return
      end

      if #input > self.max_line_bytes then
        self.discarding = true
        self.on_error(("Protocol line exceeds %d bytes"):format(self.max_line_bytes))
        return
      end

      self.buffer = input
      return
    end

    local line = input:sub(1, newline - 1)

    input = input:sub(newline + 1)

    if self.discarding then
      self.discarding = false
    else
      if line:sub(-1) == "\r" then
        line = line:sub(1, -2)
      end

      if line ~= "" then
        if #line > self.max_line_bytes then
          self.on_error(("Protocol line exceeds %d bytes"):format(self.max_line_bytes))
        else
          local ok, value = pcall(vim.json.decode, line)

          if ok then
            self.on_value(value)
          else
            self.on_error(("Invalid NDJSON response: %s"):format(tostring(value)))
          end
        end
      end
    end
  end
end

function Decoder:reset()
  self.buffer = ""
  self.discarding = false
end

return {
  Decoder = Decoder,
}
