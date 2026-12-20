import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { describe, it } from "node:test";
import { listMigrationFiles } from "../../src/db/migrate-runner";

describe("migrate-runner listMigrationFiles", () => {
  it("ignores .down.sql rollback scripts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
    fs.writeFileSync(path.join(dir, "111_a.sql"), "SELECT 1;");
    fs.writeFileSync(path.join(dir, "112_b.down.sql"), "DROP TABLE x;");
    fs.writeFileSync(path.join(dir, "112_b.sql"), "CREATE TABLE x();");
    const files = listMigrationFiles(dir);
    assert.deepEqual(files, ["111_a.sql", "112_b.sql"]);
  });
});