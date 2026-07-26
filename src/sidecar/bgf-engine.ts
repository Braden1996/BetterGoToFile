import { MAX_PROTOCOL_LINE_BYTES, type EditorResponse } from "../core/editor-protocol";
import { EditorProtocolServer } from "./editor-protocol-server";
import { NdjsonLineDecoder } from "./ndjson-line-decoder";

const server = new EditorProtocolServer({
  log: (message) => {
    process.stderr.write(`[better-go-to-file] ${message}\n`);
  },
  onResponse: writeResponse,
  onStopped: () => {
    process.stdin.pause();
  },
});
const decoder = new NdjsonLineDecoder(MAX_PROTOCOL_LINE_BYTES);

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  const decoded = decoder.push(chunk);

  for (const message of decoded.errors) {
    writeResponse({
      code: "invalid-request",
      message,
      type: "error",
    });
  }

  for (const line of decoded.lines) {
    server.acceptLine(line);
  }
});
process.stdin.on("end", () => {
  void server.stop();
});
process.once("SIGINT", () => {
  void server.stop();
});
process.once("SIGTERM", () => {
  void server.stop();
});

function writeResponse(response: EditorResponse): void {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}
