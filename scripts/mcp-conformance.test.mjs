import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { checkSchemaBudget, extractToolsFromPayload, formatMarkdownPrReport } from "mcp-schema-budget";
import { runMcpConformance } from "vitest-mcp-conformance";

const conformance = await runMcpConformance({
  kind: "stdio",
  command: process.execPath,
  args: ["dist/index.js"],
});
const failedChecks = conformance.revisions
  .flatMap((r) => r.checks)
  .filter((c) => c.status === "failed");
assert.deepEqual(failedChecks, [], `MCP wire conformance failed: ${JSON.stringify(failedChecks)}`);
assert.equal(conformance.passed, true);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/index.js"],
  stderr: "pipe",
});
const client = new Client({ name: "clipy-schema-audit", version: "1.0.0" });
await client.connect(transport);

try {
  const list = await client.listTools();
  const tools = extractToolsFromPayload(list);
  assert.ok(tools.length >= 30, `Expected >=30 tools, got ${tools.length}`);

  const report = checkSchemaBudget(tools, {
    requireDescriptions: true,
    maxTotalTokens: 22000,
    maxToolTokens: 2500,
    targetDialects: ["mcp-2026-core", "google-gemini"],
  });

  const missingDescriptions = report.dialectIssues.filter((i) => i.ruleId === "MSB007");
  assert.deepEqual(missingDescriptions, [], `Undocumented tool parameters (MSB007): ${JSON.stringify(missingDescriptions)}`);
  assert.deepEqual(
    report.dialectIssues.filter((i) => i.severity === "error"),
    [],
    `Dialect schema errors: ${JSON.stringify(report.dialectIssues)}`,
  );
  assert.equal(report.passed, true, `Schema budget violated: ${JSON.stringify(report.budgetViolations)}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatMarkdownPrReport(report) + "\n", "utf8");
  }
} finally {
  await client.close();
}

console.log("mcp conformance and schema budget: ok");
