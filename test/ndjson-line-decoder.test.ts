import { describe, expect, test } from "bun:test";
import { NdjsonLineDecoder } from "../src/sidecar/ndjson-line-decoder";

describe("NDJSON line decoder", () => {
  test("handles fragmented, coalesced, CRLF, and Unicode input", () => {
    const decoder = new NdjsonLineDecoder(1024);

    expect(decoder.push('{"query":"caf')).toEqual({ errors: [], lines: [] });
    expect(decoder.push('é"}\r\n{"query":"two"}\n')).toEqual({
      errors: [],
      lines: ['{"query":"café"}', '{"query":"two"}'],
    });
  });

  test("discards one oversized frame and resumes at the next newline", () => {
    const decoder = new NdjsonLineDecoder(8);

    expect(decoder.push("123456789")).toEqual({
      errors: ["Protocol line exceeds the 8-byte limit."],
      lines: [],
    });
    expect(decoder.push("discarded\nok\n")).toEqual({
      errors: [],
      lines: ["ok"],
    });
  });
});
