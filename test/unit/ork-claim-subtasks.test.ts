import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatB24SubtaskWebdavFileIds, subtaskStatusFromB24Failure } from "../../src/ork/claim-subtasks";

describe("ork claim subtasks unit", () => {
  it("formats UF_TASK_WEBDAV_FILES from Disk file object ids with n prefix", () => {
    assert.deepEqual(formatB24SubtaskWebdavFileIds([5001, 42]), ["n5001", "n42"]);
    assert.deepEqual(formatB24SubtaskWebdavFileIds([-1, 0, 1.5]), []);
  });

  it("maps ambiguous B24 errors to unknown and explicit refusals to failed", () => {
    assert.equal(subtaskStatusFromB24Failure("HTTP_ERROR"), "unknown");
    assert.equal(subtaskStatusFromB24Failure("INVALID_JSON"), "unknown");
    assert.equal(subtaskStatusFromB24Failure("INVALID_ENVELOPE"), "unknown");
    assert.equal(subtaskStatusFromB24Failure("TOTAL_DURATION_EXCEEDED"), "unknown");
    assert.equal(subtaskStatusFromB24Failure("TIMEOUT"), "unknown");
    assert.equal(subtaskStatusFromB24Failure("FORBIDDEN"), "failed");
    assert.equal(subtaskStatusFromB24Failure("API_ERROR"), "failed");
    assert.equal(subtaskStatusFromB24Failure("METHOD_NOT_ALLOWED"), "failed");
  });

  it("disk.file.get ID is the value stored as b24_file_id and sent with n prefix", () => {
    const diskFileObjectId = 884422;
    const webdav = formatB24SubtaskWebdavFileIds([diskFileObjectId]);
    assert.deepEqual(webdav, [`n${diskFileObjectId}`]);
    assert.match(webdav[0]!, /^n\d+$/);
  });
});