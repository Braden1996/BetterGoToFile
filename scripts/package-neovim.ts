import { execFile } from "node:child_process";
import { copyFile, cp, mkdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { EDITOR_ENGINE_VERSION, EDITOR_PROTOCOL_VERSION } from "../src/core/editor-protocol";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(process.cwd());
const sourceDirectory = path.join(repositoryRoot, "editors", "neovim");
const stagingDirectory = path.join(repositoryRoot, "dist", "neovim", "better-go-to-file.nvim");
const releaseDirectory = path.join(repositoryRoot, "dist", "release");
const archivePath = path.join(releaseDirectory, "better-go-to-file-neovim.tar.gz");

async function main(): Promise<void> {
  await rm(stagingDirectory, { force: true, recursive: true });
  await mkdir(stagingDirectory, { recursive: true });

  for (const directory of ["doc", "lua", "plugin"]) {
    await cp(path.join(sourceDirectory, directory), path.join(stagingDirectory, directory), {
      recursive: true,
    });
  }

  await mkdir(path.join(stagingDirectory, "bin"), { recursive: true });
  await copyFile(
    path.join(repositoryRoot, "out", "bgf-engine.js"),
    path.join(stagingDirectory, "bin", "bgf-engine.js"),
  );
  await copyFile(
    path.join(repositoryRoot, "out", "bgf-engine.js.map"),
    path.join(stagingDirectory, "bin", "bgf-engine.js.map"),
  );
  await copyFile(path.join(sourceDirectory, "README.md"), path.join(stagingDirectory, "README.md"));
  await copyFile(path.join(repositoryRoot, "LICENSE"), path.join(stagingDirectory, "LICENSE"));
  await writeFile(
    path.join(stagingDirectory, "engine.json"),
    `${JSON.stringify(
      {
        engineVersion: EDITOR_ENGINE_VERSION,
        entrypoint: "bin/bgf-engine.js",
        protocolVersion: EDITOR_PROTOCOL_VERSION,
        runtime: "node-or-bun",
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  await mkdir(releaseDirectory, { recursive: true });
  await rm(archivePath, { force: true });
  await execFileAsync("tar", [
    "-czf",
    archivePath,
    "-C",
    path.dirname(stagingDirectory),
    path.basename(stagingDirectory),
  ]);

  process.stdout.write(`${archivePath}\n`);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
