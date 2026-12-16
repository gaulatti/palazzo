const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

// Regression for the candidate CI audit gate (npm audit --omit=dev --audit-level=high):
// @modelcontextprotocol/sdk makes cross-spawn a production dependency, and cross-spawn
// below 7.1.1 carries critical and high advisories (GHSA-ghv9-86vm-4v8m,
// GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).
const lock = JSON.parse(
  readFileSync(join(__dirname, "..", "package-lock.json"), "utf8"),
);

function atLeast(version, minimum) {
  const a = version.split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

test("the MCP SDK is pinned exactly", () => {
  assert.equal(lock.packages[""].dependencies["@modelcontextprotocol/sdk"], "1.32.2");
  assert.equal(lock.packages["node_modules/@modelcontextprotocol/sdk"].version, "1.32.2");
});

test("every locked cross-spawn is outside the critical and high advisory range", () => {
  const entries = Object.entries(lock.packages).filter(([path]) =>
    path.endsWith("node_modules/cross-spawn"),
  );
  assert.ok(entries.length > 0);
  for (const [path, entry] of entries) {
    assert.ok(atLeast(entry.version, "7.1.1"), `${path} is ${entry.version}`);
  }
});
