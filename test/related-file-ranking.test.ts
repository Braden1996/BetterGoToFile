import { describe, expect, test } from "bun:test";
import type { FileEntry } from "../src/workspace";
import {
  extractModuleSpecifiers,
  rankCounterpartFiles,
  rankRelatedFiles,
} from "../src/app/commands/related-file-ranking";

describe("related file ranking", () => {
  test("puts imported files and conventional counterparts ahead of nearby files", () => {
    const active = createEntry("packages/ui/src/button.tsx", {
      packageRoot: "packages/ui",
    });
    const imported = createEntry("packages/ui/src/theme.ts", {
      packageRoot: "packages/ui",
    });
    const testFile = createEntry("packages/ui/src/button.test.tsx", {
      packageRoot: "packages/ui",
    });
    const nearby = createEntry("packages/ui/src/card.tsx", {
      packageRoot: "packages/ui",
    });

    const ranked = rankRelatedFiles(active, [nearby, active, testFile, imported], {
      importSpecifiers: ["./theme"],
    });

    expect(ranked.map(({ entry }) => entry.relativePath)).toEqual([
      imported.relativePath,
      testFile.relativePath,
      nearby.relativePath,
    ]);
    expect(ranked[0]?.reasons).toContain("imported by the active file");
    expect(ranked[1]?.reasons).toContain("implementation ↔ test");
  });

  test("resolves index imports and common workspace aliases", () => {
    const active = createEntry("apps/web/src/pages/home.tsx");
    const relativeIndex = createEntry("apps/web/src/pages/widgets/index.ts");
    const aliased = createEntry("apps/web/src/lib/query-client.ts");
    const unrelatedPackage = createEntry("packages/query-client.ts");

    const ranked = rankRelatedFiles(active, [active, unrelatedPackage, aliased, relativeIndex], {
      importSpecifiers: ["./widgets", "@/lib/query-client"],
    });

    expect(ranked.slice(0, 2).map(({ entry }) => entry.identityPath)).toEqual([
      relativeIndex.identityPath,
      aliased.identityPath,
    ]);
    expect(
      (ranked.find(({ entry }) => entry === unrelatedPackage)?.reasons ?? []).includes(
        "imported by the active file",
      ),
    ).toBe(false);
  });

  test("resolves scoped workspace-package index imports", () => {
    const active = createEntry("apps/web/src/page.tsx");
    const packageIndex = createEntry("packages/design-system/index.ts");
    const unrelated = createEntry("packages/other/index.ts");
    const ranked = rankRelatedFiles(active, [active, unrelated, packageIndex], {
      importSpecifiers: ["@acme/design-system"],
    });

    expect(ranked[0]?.entry).toBe(packageIndex);
    expect(ranked[0]?.reasons).toContain("imported by the active file");
  });

  test("never crosses an explicit multi-root workspace boundary", () => {
    const active = createEntry("src/button.ts", { workspaceFolderPath: "/repo/a" });
    const localTest = createEntry("src/button.test.ts", {
      workspaceFolderPath: "/repo/a",
    });
    const otherWorkspaceTest = createEntry("src/button.test.ts", {
      identityPath: "/repo/b\u0000src/button.test.ts",
      workspaceFolderPath: "/repo/b",
    });

    const ranked = rankRelatedFiles(active, [active, otherWorkspaceTest, localTest]);

    expect(ranked.map(({ entry }) => entry.identityPath)).toEqual([localTest.identityPath]);
  });

  test("surfaces files that repeatedly changed with the active file", () => {
    const active = createEntry("apps/api/src/query.ts");
    const nearby = createEntry("apps/api/src/other.ts");
    const cochanged = createEntry("packages/contracts/src/query-contract.ts");
    const ranked = rankRelatedFiles(active, [active, nearby, cochanged], {
      cochangeSignals: new Map([
        [
          cochanged.identityPath,
          {
            commitCount: 7,
            score: 1,
          },
        ],
      ]),
    });

    expect(ranked[0]?.entry).toBe(cochanged);
    expect(ranked[0]?.reasons).toContain("changed together in 7 commits");
  });

  test("is deterministic for ties and respects a bounded limit", () => {
    const active = createEntry("src/feature/main.ts");
    const entries = [
      createEntry("src/feature/zeta.ts"),
      createEntry("src/feature/alpha.ts"),
      createEntry("src/feature/beta.ts"),
      active,
    ];

    expect(
      rankRelatedFiles(active, entries, { limit: 2 }).map(({ entry }) => entry.basename),
    ).toEqual(["alpha.ts", "beta.ts"]);
  });
});

describe("counterpart file ranking", () => {
  test("recognizes implementation, test, story, and generated families", () => {
    const active = createEntry("src/components/button.tsx", {
      packageRoot: "src",
    });
    const entries = [
      createEntry("src/components/button.stories.tsx", { packageRoot: "src" }),
      createEntry("src/components/button.test.tsx", { packageRoot: "src" }),
      createEntry("src/components/button.generated.tsx", { packageRoot: "src" }),
      createEntry("src/components/card.test.tsx", { packageRoot: "src" }),
      active,
    ];

    const ranked = rankCounterpartFiles(active, entries);

    expect(ranked.map(({ entry }) => entry.basename)).toEqual([
      "button.generated.tsx",
      "button.stories.tsx",
      "button.test.tsx",
    ]);
    expect(ranked.every(({ confidence }) => confidence === "high")).toBe(true);
  });

  test("recognizes router-service and schema-migration role pairs", () => {
    const router = createEntry("apps/api/src/user-router.ts", {
      packageRoot: "apps/api",
    });
    const service = createEntry("apps/api/src/user-service.ts", {
      packageRoot: "apps/api",
    });
    const schema = createEntry("apps/api/db/schema.prisma", {
      packageRoot: "apps/api",
    });
    const migration = createEntry("apps/api/db/migrations/migration.sql", {
      packageRoot: "apps/api",
    });

    expect(rankCounterpartFiles(router, [schema, router, service, migration])[0]?.entry).toBe(
      service,
    );
    expect(rankCounterpartFiles(schema, [schema, router, service, migration])[0]?.entry).toBe(
      migration,
    );
  });

  test("does not treat generic index files in distant directories as counterparts", () => {
    const active = createEntry("packages/a/src/index.ts");
    const distant = createEntry("packages/b/src/index.ts");

    expect(rankCounterpartFiles(active, [active, distant])).toEqual([]);
  });
});

describe("module specifier extraction", () => {
  test("extracts static, dynamic, required, and re-exported modules once", () => {
    expect(
      extractModuleSpecifiers(`
        import { thing } from "./thing";
        import "./styles.css";
        export { other } from "./other";
        const lazy = import("./lazy");
        const legacy = require("./thing");
      `),
    ).toEqual(["./thing", "./styles.css", "./other", "./lazy"]);
  });
});

interface EntryOptions {
  readonly identityPath?: string;
  readonly packageRoot?: string;
  readonly workspaceFolderPath?: string;
}

function createEntry(relativePath: string, options: EntryOptions = {}): FileEntry {
  const basename = relativePath.split("/").at(-1) ?? relativePath;
  const directory = relativePath.includes("/")
    ? relativePath.slice(0, relativePath.lastIndexOf("/"))
    : "";
  const workspaceFolderPath = options.workspaceFolderPath ?? "/repo";
  const identityPath = options.identityPath ?? `${workspaceFolderPath}\u0000${relativePath}`;

  return {
    uri: {
      fsPath: `${workspaceFolderPath}/${relativePath}`,
      path: `${workspaceFolderPath}/${relativePath}`,
      scheme: "file",
    },
    basename,
    relativePath,
    identityPath,
    directory,
    packageRoot: options.packageRoot,
    packageRootIdentity: options.packageRoot
      ? `${workspaceFolderPath}\u0000${options.packageRoot}`
      : undefined,
    workspaceFolderPath,
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  } as FileEntry;
}
