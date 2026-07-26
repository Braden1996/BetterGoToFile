import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { DEFAULT_BETTER_GO_TO_FILE_CONFIG } from "../src/config/schema";

interface ExtensionManifest {
  readonly activationEvents?: readonly string[];
  readonly contributes?: {
    readonly commands?: readonly { readonly command: string }[];
    readonly configuration?: {
      readonly properties?: Readonly<
        Record<
          string,
          {
            readonly type?: string;
            readonly scope?: string;
            readonly default?: unknown;
          }
        >
      >;
    };
    readonly keybindings?: readonly {
      readonly command: string;
      readonly key: string;
      readonly mac?: string;
      readonly when?: string;
      readonly args?: {
        readonly commands?: readonly string[];
      };
    }[];
  };
}

describe("extension activation", () => {
  test("stays dormant until one of its contributed commands is invoked", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(__dirname, "../package.json"), "utf8"),
    ) as ExtensionManifest;
    const activationEvents = manifest.activationEvents ?? [];
    const contributedCommands = (manifest.contributes?.commands ?? []).map(
      ({ command }) => command,
    );

    expect(activationEvents.includes("onStartupFinished")).toBe(false);

    for (const command of contributedCommands) {
      expect(activationEvents.includes(`onCommand:${command}`)).toBe(true);
    }
  });

  test("warms contributor history only after primary picker dependencies are ready", async () => {
    const contributorIndexSource = await readFile(
      path.join(__dirname, "../src/workspace/contributor-relationship-index.ts"),
      "utf8",
    );
    const searchRuntimeSource = await readFile(
      path.join(__dirname, "../src/search/search-runtime.ts"),
      "utf8",
    );

    expect(contributorIndexSource.includes("startBackgroundWarm")).toBe(true);
    expect(searchRuntimeSource.includes("CONTRIBUTOR_BACKGROUND_WARM_DELAY_MS")).toBe(true);
    expect(searchRuntimeSource.indexOf("this.pickerReadyPromise = Promise.all")).toBeLessThan(
      searchRuntimeSource.indexOf("this.contributorRelationshipIndex.startBackgroundWarm()"),
    );
    expect(DEFAULT_BETTER_GO_TO_FILE_CONFIG.contributorRelationships.backgroundRefresh).toBe(true);
  });

  test("conditionally replaces the built-in Go to File shortcut", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(__dirname, "../package.json"), "utf8"),
    ) as ExtensionManifest;
    const settingId = "betterGoToFile.replaceBuiltInGoToFile";
    const setting = manifest.contributes?.configuration?.properties?.[settingId];
    const keybindings = manifest.contributes?.keybindings ?? [];
    const primaryKeybinding = keybindings.find(
      ({ command, key }) => command === "betterGoToFile.open" && key === "ctrl+p",
    );
    const secondaryKeybinding = keybindings.find(
      ({ command, key }) => command === "betterGoToFile.open" && key === "ctrl+e",
    );

    expect(setting?.type).toBe("boolean");
    expect(setting?.scope).toBe("application");
    expect(setting?.default).toBe(false);
    expect(primaryKeybinding).toEqual({
      command: "betterGoToFile.open",
      key: "ctrl+p",
      mac: "cmd+p",
      when: `config.${settingId} && workspaceFolderCount > 0 && !inQuickOpen && !terminalFocus`,
    });
    expect(secondaryKeybinding).toEqual({
      command: "betterGoToFile.open",
      key: "ctrl+e",
      when: `config.${settingId} && workspaceFolderCount > 0 && !inQuickOpen && !isMac && !terminalFocus`,
    });
    expect(keybindings.some(({ command }) => command === "runCommands")).toBe(false);
    expect(keybindings.some(({ command }) => command === "-workbench.action.quickOpen")).toBe(
      false,
    );
  });
});
