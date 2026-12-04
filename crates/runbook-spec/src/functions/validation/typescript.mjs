import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const result = { release: process.versions.node };
const source = readFileSync(0, "utf8");
let stripped;
try {
  stripped = stripTypeScriptTypes(source, {
    mode: "strip",
    sourceUrl: "runbook-input.ts",
  });
} catch (error) {
  if (
    error.code !== "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" &&
    error.code !== "ERR_INVALID_TYPESCRIPT_SYNTAX"
  ) {
    throw error;
  }
  const [location, ...snippet] = error.stack.split("\n", 12);
  const marker = snippet.find((line) => /^\s*\^/.test(line));
  result.error = {
    message: error.message.slice(0, 512),
    line: Number(location.match(/^runbook-input\.ts:(\d+)$/)?.[1] ?? 1),
    column: marker === undefined ? 1 : marker.indexOf("^") + 1,
    unsupported: error.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
  };
}

if (stripped !== undefined) {
  const checked = spawnSync(
    process.execPath,
    ["--no-warnings", "--max-old-space-size=96", "--input-type=module", "--check"],
    { input: stripped, encoding: "utf8", maxBuffer: 256 * 1024 },
  );
  if (checked.error || checked.signal) {
    throw checked.error ?? Error("The syntax checker did not exit normally");
  }
  if (checked.status !== 0) {
    const [location, , caret] = checked.stderr.split("\n", 3);
    result.error = {
      message: "The stripped TypeScript is invalid ES module syntax.",
      line: Number(location.match(/^\[stdin\]:(\d+)$/)?.[1] ?? 1),
      column: Math.max(1, (caret?.indexOf("^") ?? -1) + 1),
    };
  }
}

process.stdout.write(JSON.stringify(result));
