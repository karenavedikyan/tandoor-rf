import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendClaimMaterialsToSubtaskDescription,
  assigneeHasClaimTaskAccess,
  buildClaimMaterialsPortalLine,
  CLAIM_MATERIALS_LINE_PREFIX,
  formatB24SubtaskWebdavFileIds,
  mergeAuditorIds,
  normalizeSubtaskTitleForDedup,
  parseClaimTaskParticipantsFromRecord,
  subtaskStatusFromB24Failure,
  subtaskUnknownOutcomeMessage,
} from "../../src/ork/claim-subtasks";
import { normalizeB24MessageTextForDedup } from "../../src/ork/claim-b24-messages";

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

  it("normalizes B24 message text for dedup", () => {
    assert.equal(normalizeB24MessageTextForDedup("  Привет\u00A0мир  "), "привет мир");
    assert.equal(normalizeB24MessageTextForDedup("A"), "a");
  });

  it("normalizes subtask titles for dedup", () => {
    assert.equal(normalizeSubtaskTitleForDedup("  Подзадача   тест  "), "подзадача тест");
    assert.equal(normalizeSubtaskTitleForDedup("ABC"), "abc");
    assert.equal(normalizeSubtaskTitleForDedup("a\u00A0b"), "a b");
    assert.equal(normalizeSubtaskTitleForDedup("\u00A0Под\u00A0задача\u00A0"), "под задача");
  });

  it("STALE_PENDING message asks to check B24 without new idempotency key", () => {
    const msg = subtaskUnknownOutcomeMessage("STALE_PENDING");
    assert.match(msg, /проверьте задачу в Битрикс24/i);
    assert.doesNotMatch(msg, /Idempotency-Key/i);
  });

  it("builds claim materials portal line for assignee and claim task", () => {
    process.env.BITRIX24_ENABLED = "true";
    process.env.BITRIX24_WEBHOOK_URL = "https://example.bitrix24.ru/rest/1/secret/";
    process.env.BITRIX24_PORTAL_PUBLIC_URL = "https://example.bitrix24.ru";
    const line = buildClaimMaterialsPortalLine(9110101, 88102);
    assert.ok(line);
    assert.ok(line!.startsWith(CLAIM_MATERIALS_LINE_PREFIX));
    assert.match(line!, /\/company\/personal\/user\/88102\/tasks\/task\/view\/9110101\//);
    const desc = appendClaimMaterialsToSubtaskDescription("Текст агента", 9110101, 88102);
    assert.match(desc, /^Текст агента\nВсе материалы: /);
  });

  it("requires auditors and accomplices keys on task record before update", () => {
    const full = parseClaimTaskParticipantsFromRecord({
      CREATED_BY: "1",
      RESPONSIBLE_ID: "2",
      ACCOMPLICES: {},
      AUDITORS: {},
    });
    assert.ok(full);
    assert.deepEqual(full!.auditorIds, []);
    assert.deepEqual(full!.accompliceIds, []);
    assert.equal(parseClaimTaskParticipantsFromRecord({ CREATED_BY: "1", RESPONSIBLE_ID: "2", ACCOMPLICES: {} }), null);
    assert.equal(parseClaimTaskParticipantsFromRecord({ CREATED_BY: "1", RESPONSIBLE_ID: "2", AUDITORS: {} }), null);
  });

  it("parses auditors and accomplices from Bitrix array or object shapes", () => {
    const fromArray = parseClaimTaskParticipantsFromRecord({
      CREATED_BY: "1",
      RESPONSIBLE_ID: "2",
      auditors: ["88001", "88002"],
      accomplices: [],
    });
    assert.deepEqual(fromArray!.auditorIds, [88001, 88002]);
    assert.deepEqual(fromArray!.accompliceIds, []);
    const fromObject = parseClaimTaskParticipantsFromRecord({
      CREATED_BY: "1",
      RESPONSIBLE_ID: "2",
      AUDITORS: { "88001": "88001", "88002": "88002" },
      ACCOMPLICES: {},
    });
    assert.deepEqual(fromObject!.auditorIds, [88001, 88002]);
    assert.equal(
      parseClaimTaskParticipantsFromRecord({
        CREATED_BY: "1",
        RESPONSIBLE_ID: "2",
        AUDITORS: "88001",
        ACCOMPLICES: [],
      }),
      null,
    );
    assert.equal(
      parseClaimTaskParticipantsFromRecord({
        CREATED_BY: "1",
        RESPONSIBLE_ID: "2",
        AUDITORS: [],
        ACCOMPLICES: 42,
      }),
      null,
    );
  });

  it("detects existing claim task participants and merges auditors", () => {
    assert.equal(assigneeHasClaimTaskAccess(5, 1, 2, [3], [4]), false);
    assert.equal(assigneeHasClaimTaskAccess(2, 1, 2, [3], [4]), true);
    assert.equal(assigneeHasClaimTaskAccess(4, 1, 2, [3], [4]), true);
    assert.deepEqual(mergeAuditorIds([10, 20], 30), [10, 20, 30]);
    assert.deepEqual(mergeAuditorIds([10, 20], 10), [10, 20]);
  });

  it("disk.file.get ID is the value stored as b24_file_id and sent with n prefix", () => {
    const diskFileObjectId = 884422;
    const webdav = formatB24SubtaskWebdavFileIds([diskFileObjectId]);
    assert.deepEqual(webdav, [`n${diskFileObjectId}`]);
    assert.match(webdav[0]!, /^n\d+$/);
  });
});