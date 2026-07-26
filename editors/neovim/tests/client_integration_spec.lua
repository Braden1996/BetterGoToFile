local test = dofile(vim.fs.joinpath(vim.g.better_go_to_file_test_root, "testlib.lua"))
local Client = require("better_go_to_file.client").Client
local config_module = require("better_go_to_file.config")

return {
  ["uses Bun when packaged JavaScript is present without Node"] = function()
    local original_executable = vim.fn.executable
    local original_exepath = vim.fn.exepath
    local original_filereadable = vim.fn.filereadable
    local command

    local ok, error = xpcall(function()
      vim.fn.executable = function()
        return 0
      end
      vim.fn.exepath = function(name)
        return name == "bun" and "/test/bin/bun" or ""
      end
      vim.fn.filereadable = function(path)
        return path:match("/bin/bgf%-engine%.js$") and 1 or 0
      end
      command = Client.resolve_command(config_module.resolve())
    end, debug.traceback)

    vim.fn.executable = original_executable
    vim.fn.exepath = original_exepath
    vim.fn.filereadable = original_filereadable

    if not ok then
      error(error)
    end

    test.assert_equal("/test/bin/bun", command[1])
    test.assert_match("/editors/neovim/bin/bgf%-engine%.js$", command[2])
  end,

  ["serializes restart after an uncooperative failed engine"] = function()
    local directory = test.temp_directory()
    local state_directory = vim.fs.joinpath(directory, ".state")
    local engine = vim.fs.joinpath(directory, "restart-engine.js")
    local launches = vim.fs.joinpath(directory, "launches.txt")

    test.write(engine, {
      'const fs = require("node:fs");',
      "const launches = process.argv[2];",
      "let launch = 0;",
      "try { launch = Number(fs.readFileSync(launches, \"utf8\")) || 0; } catch {}",
      "launch += 1;",
      "fs.writeFileSync(launches, String(launch));",
      'process.on("SIGTERM", () => {});',
      'process.stdin.setEncoding("utf8");',
      'let buffer = "";',
      'process.stdin.on("data", (chunk) => {',
      "  buffer += chunk;",
      '  let newline = buffer.indexOf("\\n");',
      "  while (newline >= 0) {",
      "    const line = buffer.slice(0, newline);",
      "    buffer = buffer.slice(newline + 1);",
      "    if (line) {",
      "      const request = JSON.parse(line);",
      '      if (request.type === "initialize") {',
      "        const response = {",
      "          id: request.id,",
      "          protocolVersion: launch === 1 ? 999 : 1,",
      '          type: "ready",',
      "        };",
      '        process.stdout.write(JSON.stringify(response) + "\\n");',
      "      }",
      "    }",
      '    newline = buffer.indexOf("\\n");',
      "  }",
      "});",
      "setTimeout(() => process.exit(0), 15000);",
    })

    local config = config_module.resolve({
      engine = {
        command = { vim.fn.exepath("bun"), engine, launches },
        request_timeout_ms = 3000,
        startup_timeout_ms = 3000,
      },
      state_directory = state_directory,
    })
    local client = Client.new({
      config = config,
      roots = {
        {
          name = "fixture",
          path = directory,
        },
      },
      state_directory = state_directory,
    })
    local first_error
    local second_error = "pending"

    client:ensure_ready(function(error)
      first_error = error
      client:ensure_ready(function(restart_error)
        second_error = restart_error
      end)
    end)
    test.wait(function()
      return first_error ~= nil and second_error ~= "pending"
    end, 10000)
    test.assert_match("invalid ready response", first_error)
    test.assert_equal(nil, second_error)
    test.assert_equal("2", vim.fn.readfile(launches)[1])

    client:stop({ force = true })
    test.wait(function()
      return client:status_snapshot().status == "stopped"
    end, 5000)
    test.remove_directory(directory)
  end,

  ["searches, refreshes, and records through the real long-lived sidecar"] = function()
    local directory = test.temp_directory()
    local state_directory = vim.fs.joinpath(directory, ".state")
    local alpha_path = vim.fs.joinpath(directory, "src", "alpha.ts")
    local beta_path = vim.fs.joinpath(directory, "src", "beta.ts")

    test.write(alpha_path, { "export const alpha = true" })
    test.write(beta_path, { "export const beta = true" })

    local repository_root = vim.fs.dirname(
      vim.fs.dirname(vim.fs.dirname(vim.g.better_go_to_file_test_root))
    )
    local engine = vim.fs.joinpath(repository_root, "src", "sidecar", "bgf-engine.ts")
    local config = config_module.resolve({
      engine = {
        command = { vim.fn.exepath("bun"), "run", engine },
        request_timeout_ms = 10000,
        startup_timeout_ms = 30000,
      },
      state_directory = state_directory,
    })
    local client = Client.new({
      config = config,
      roots = {
        {
          name = "fixture",
          path = directory,
        },
      },
      state_directory = state_directory,
    })
    local first_response
    local first_error
    local first_revision = client:next_revision()

    client:search({
      query = "alpha",
      revision = first_revision,
    }, function(error, response)
      first_error = error
      first_response = response
    end)
    test.wait(function()
      return first_error ~= nil or first_response ~= nil
    end, 30000)
    test.assert_equal(nil, first_error)
    test.assert_equal("results", first_response.type)
    test.assert_equal(alpha_path, first_response.items[1].absolutePath)

    local selected = false

    client:select({
      identityPath = first_response.items[1].identityPath,
      query = first_response.query,
      revision = first_revision,
    }, function(error)
      test.assert_equal(nil, error)
      selected = true
    end)
    test.wait(function()
      return selected
    end)

    local gamma_path = vim.fs.joinpath(directory, "src", "gamma.ts")

    test.write(gamma_path, { "export const gamma = true" })

    local refreshed
    local refresh_error

    client:refresh(function(error, response)
      refresh_error = error
      refreshed = response
    end)
    test.wait(function()
      return refresh_error ~= nil or refreshed ~= nil
    end, 30000)
    test.assert_equal(nil, refresh_error)
    test.assert_equal("refreshed", refreshed.type)

    local second_response
    local second_error

    client:search({
      query = "gamma",
      revision = client:next_revision(),
    }, function(error, response)
      second_error = error
      second_response = response
    end)
    test.wait(function()
      return second_error ~= nil or second_response ~= nil
    end, 30000)
    test.assert_equal(nil, second_error)
    test.assert_equal(gamma_path, second_response.items[1].absolutePath)

    client:stop()
    test.wait(function()
      return client:status_snapshot().status == "stopped"
    end, 5000)
    test.remove_directory(directory)
  end,
}
