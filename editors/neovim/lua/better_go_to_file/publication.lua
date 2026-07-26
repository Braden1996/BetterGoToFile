local Publication = {}
Publication.__index = Publication

function Publication.new()
  return setmetatable({
    current_revision = nil,
    last_input = nil,
    published_revision = nil,
  }, Publication)
end

function Publication:begin_input(input, revision)
  if input == self.last_input then
    return nil
  end

  self.last_input = input
  self.current_revision = revision

  return revision
end

function Publication:can_publish(revision)
  return revision == self.current_revision and self.published_revision ~= revision
end

function Publication:try_publish(revision)
  if not self:can_publish(revision) then
    return false
  end

  self.published_revision = revision

  return true
end

return {
  Publication = Publication,
}
