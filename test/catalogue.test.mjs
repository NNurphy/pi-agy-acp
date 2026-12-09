import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { catalogueFailureEvidence } = await import("../src/agy-log.ts");

test("a dropped loadCodeAssist call is reported as the reason for an empty catalogue", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-log-"));
  const file = join(dir, "acp-server-20261210_023307-4242.log");
  writeFileSync(
    file,
    [
      "I1210 02:33:07.669 model_configs.go:239] Auth mode is unspecified, skipping fetchAvailableModels and returning empty response",
      'E1210 02:33:12.777 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
      "I1210 02:33:12.9 server.go:1450] Stream goroutine exited",
    ].join("\n"),
  );
  const evidence = catalogueFailureEvidence(4242, dir);
  assert.match(evidence ?? "", /loadCodeAssist.*EOF/u);
});

test("no matching line means no invented cause", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-log-"));
  writeFileSync(join(dir, "acp-server-x-77.log"), "I1210 02:33:07 everything is fine\n");
  assert.equal(catalogueFailureEvidence(77, dir), undefined);
});
