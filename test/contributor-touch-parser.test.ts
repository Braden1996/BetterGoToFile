import { describe, expect, test } from "bun:test";
import { collectContributorTouchesFromGitRecords } from "../src/workspace/contributor-touch-parser";

describe("contributor touch streaming parser", () => {
  test("parses ordinary and renamed numstat records without buffering stdout", () => {
    const touches = collectContributorTouchesFromGitRecords([
      "\u001eAlice\u001falice@example.com\u001f100\u001fImplement feature",
      "\n10\t2\tsrc/new.ts",
      "3\t4\t",
      "src/old-name.ts",
      "src/new-name.ts",
    ]);

    expect(touches.length).toBe(1);
    expect(touches[0]?.contributor.key).toBe("email:alice@example.com");
    expect(touches[0]?.committedAtMs).toBe(100_000);
    expect(touches[0]?.files).toEqual([
      {
        addedLineCount: 10,
        deletedLineCount: 2,
        path: "src/new.ts",
      },
      {
        addedLineCount: 3,
        deletedLineCount: 4,
        path: "src/new-name.ts",
        previousPath: "src/old-name.ts",
        status: "R",
      },
    ]);
  });

  test("drops oversized mechanical commits and enforces a total path cap", () => {
    const touches = collectContributorTouchesFromGitRecords(
      [
        "\u001eBot\u001fbot@example.com\u001f100\u001fGenerated",
        "\n1\t1\ta.ts",
        "1\t1\tb.ts",
        "\u001eAlice\u001falice@example.com\u001f101\u001fUseful",
        "\n1\t1\tc.ts",
        "\u001eAlice\u001falice@example.com\u001f102\u001fBeyond cap",
        "\n1\t1\td.ts",
      ],
      {
        maxFilesPerCommit: 1,
        maxPathRecords: 3,
      },
    );

    expect(touches.map(({ message }) => message)).toEqual(["Useful"]);
    expect(touches.at(0)?.files?.at(0)?.path).toBe("c.ts");
  });
});
