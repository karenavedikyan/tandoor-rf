import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatB24SubtaskWebdavFileIds } from "../../src/ork/claim-subtasks";

describe("ork claim subtasks unit", () => {
  it("formats UF_TASK_WEBDAV_FILES from Disk file object ids with n prefix", () => {
    assert.deepEqual(formatB24SubtaskWebdavFileIds([5001, 42]), ["n5001", "n42"]);
    assert.deepEqual(formatB24SubtaskWebdavFileIds([-1, 0, 1.5]), []);
  });

  it("disk.file.get ID is the value stored as b24_file_id and sent with n prefix", () => {
    const diskFileObjectId = 884422;
    const webdav = formatB24SubtaskWebdavFileIds([diskFileObjectId]);
    assert.deepEqual(webdav, [`n${diskFileObjectId}`]);
    assert.match(webdav[0]!, /^n\d+$/);
  });
});