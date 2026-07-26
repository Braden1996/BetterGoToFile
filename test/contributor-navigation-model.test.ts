import { describe, expect, test } from "bun:test";
import {
  buildContributorChoices,
  buildContributorFileChoices,
  buildFileExpertChoices,
  formatContributorActivityAge,
  formatContributorSignal,
  type FileExpertEvidence,
} from "../src/app/commands/contributor-navigation-model";
import type { FileEntry } from "../src/workspace";

type ContributorSnapshot = Parameters<typeof buildContributorChoices>[0][number];
type ContributorSummary = ContributorSnapshot["contributors"][number];

describe("contributor navigation model", () => {
  test("prioritizes the active workspace and collapses canonical contributor aliases", () => {
    const braden = createSummary("email:braden@example.com", "Braden", {
      touchedCommitCount: 8,
      recentCommitCount: 2,
    });
    const strongerCanonicalBraden = createSummary("email:braden@example.com", "Braden Marshall", {
      touchedCommitCount: 12,
      recentCommitCount: 4,
    });
    const alex = createSummary("email:alex@example.com", "Alex", {
      touchedCommitCount: 80,
      recentCommitCount: 20,
    });
    const choices = buildContributorChoices(
      [
        createSnapshot("/other", "other", [alex]),
        createSnapshot(
          "/workspace",
          "workspace",
          [braden, strongerCanonicalBraden],
          strongerCanonicalBraden.contributor.key,
        ),
      ],
      {
        activeWorkspaceFolderPath: "/workspace",
      },
    );

    expect(choices.length).toBe(2);
    expect(choices[0]?.workspaceFolderPath).toBe("/workspace");
    expect(choices[0]?.isCurrentContributor).toBe(true);
    expect(choices[0]?.contributor).toEqual({
      key: "email:braden@example.com",
      name: "Braden Marshall",
      email: "braden@example.com",
    });
    expect(choices[0]?.summary.touchedCommitCount).toBe(12);
    expect(choices[0]?.summary.recentCommitCount).toBe(4);
    expect(choices[1]?.contributor.name).toBe("Alex");
  });

  test("keeps distinct canonical contributors even when their display names match", () => {
    const choices = buildContributorChoices([
      createSnapshot("/workspace", "workspace", [
        createSummary("email:sam.one@example.com", "Sam"),
        createSummary("email:sam.two@example.com", "Sam"),
      ]),
    ]);

    expect(choices.map(({ contributor }) => contributor.key)).toEqual([
      "email:sam.one@example.com",
      "email:sam.two@example.com",
    ]);
  });

  test("deduplicates and deterministically ranks canonical file experts", () => {
    const choices = buildFileExpertChoices([
      createExpert("email:alex@example.com", "Alex", 0.42),
      createExpert("email:braden@example.com", "Braden alias", 0.31),
      createExpert("email:braden@example.com", "Braden Marshall", 0.78),
      createExpert("email:taylor@example.com", "Taylor", Number.POSITIVE_INFINITY),
    ]);

    expect(choices.length).toBe(3);
    expect(choices.map(({ contributor }) => contributor.name)).toEqual([
      "Braden Marshall",
      "Alex",
      "Taylor",
    ]);
    expect(choices.map(({ expertiseScore }) => expertiseScore)).toEqual([0.78, 0.42, 0]);
  });

  test("deduplicates contributor files and sorts by signal with stable path ties", () => {
    const lowDuplicate = createFile("src/zeta.ts", 0.2);
    const highDuplicate = {
      ...lowDuplicate,
      relevanceScore: 0.9,
      recentWeight: 4,
    };
    const choices = buildContributorFileChoices([
      createFile("src/beta.ts", 0.5),
      lowDuplicate,
      createFile("src/alpha.ts", 0.5),
      highDuplicate,
    ]);

    expect(choices.length).toBe(3);
    expect(choices.map(({ entry }) => entry.relativePath)).toEqual([
      "src/zeta.ts",
      "src/alpha.ts",
      "src/beta.ts",
    ]);
    expect(choices[0]?.recentWeight).toBe(4);
  });

  test("formats bounded signals and understandable activity ages", () => {
    expect(formatContributorSignal(0.724)).toBe("72.4%");
    expect(formatContributorSignal(9)).toBe("100.0%");
    expect(formatContributorSignal(Number.NaN)).toBe("0.0%");
    expect(formatContributorActivityAge(0.8)).toBe("active today");
    expect(formatContributorActivityAge(1.9)).toBe("active 1 day ago");
    expect(formatContributorActivityAge(Number.POSITIVE_INFINITY)).toBe("unknown activity");
  });
});

function createSnapshot(
  workspaceFolderPath: string,
  workspaceFolderName: string,
  contributors: readonly ContributorSummary[],
  currentContributorKey?: string,
): ContributorSnapshot {
  const currentContributor = contributors.find(
    ({ contributor }) => contributor.key === currentContributorKey,
  )?.contributor;

  return {
    workspaceFolderName,
    workspaceFolderPath,
    repoRootPath: workspaceFolderPath,
    status: currentContributor ? "ready" : "no-current-contributor",
    currentContributor,
    currentContributorFileCount: currentContributor ? 10 : 0,
    currentContributorCommitCount: currentContributor ? 10 : 0,
    currentContributorAreaFastWeight: 1,
    currentContributorAreaSlowWeight: 1,
    currentContributorFileFastWeight: 1,
    currentContributorFileSlowWeight: 1,
    trackedFileCount: 100,
    contributorCount: contributors.length,
    contributors,
    relationships: [],
    topContributors: contributors,
  };
}

function createSummary(
  key: string,
  name: string,
  overrides: Partial<ContributorSummary> = {},
): ContributorSummary {
  return {
    contributor: {
      key,
      name,
      email: key.startsWith("email:") ? key.slice("email:".length) : undefined,
    },
    touchedFileCount: 10,
    touchedCommitCount: 10,
    recentCommitCount: 3,
    lastCommitAgeDays: 2,
    areaFastWeight: 1,
    areaSlowWeight: 1,
    fileFastWeight: 1,
    fileSlowWeight: 1,
    broadness: 0.2,
    ...overrides,
  };
}

function createExpert(key: string, name: string, expertiseScore: number): FileExpertEvidence {
  return {
    contributor: {
      key,
      name,
      email: key.startsWith("email:") ? key.slice("email:".length) : undefined,
    },
    expertiseScore,
    recentWeight: expertiseScore,
    durableWeight: expertiseScore / 2,
    touchedFileCount: 20,
    touchedCommitCount: 30,
    recentCommitCount: 4,
    lastCommitAgeDays: 2,
    broadness: 0.2,
  };
}

function createFile(relativePath: string, relevanceScore: number) {
  const basename = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const directory = relativePath.slice(0, relativePath.lastIndexOf("/"));
  const entry: FileEntry = {
    uri: {} as FileEntry["uri"],
    basename,
    relativePath,
    identityPath: relativePath,
    directory,
    workspaceFolderPath: "/workspace",
    workspaceFolderName: "workspace",
    searchBasename: basename.toLowerCase(),
    searchPath: relativePath.toLowerCase(),
  };

  return {
    entry,
    relevanceScore,
    recentWeight: 1,
    durableWeight: 0.5,
  };
}
