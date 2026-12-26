import { test } from "node:test";
import assert from "node:assert/strict";
import { archivePath, pageCount, toCsv, withRetry } from "../src/report/archive.ts";

test("an export is written inside the export directory", () => {
  assert.equal(archivePath("/data/exports", "2026-12.csv"), "/data/exports/2026-12.csv");
});

test("a name that climbs out of the export directory is refused", () => {
  assert.throws(() => archivePath("/data/exports", "../../etc/passwd"), /escapes the export directory/);
});

test("page count for a full set of pages", () => {
  assert.equal(pageCount(40, 20), 2);
});

test("the CSV has a header and one row per review", () => {
  const csv = toCsv([{ id: "r1", createdAt: "2026-12-01T00:00:00Z", title: "Add refunds", findings: 2 }]);
  assert.equal(csv, "id,createdAt,title,findings\nr1,2026-12-01T00:00:00Z,Add refunds,2");
});

test("a successful upload returns its result", async () => {
  assert.equal(await withRetry(async () => "uploaded"), "uploaded");
});
