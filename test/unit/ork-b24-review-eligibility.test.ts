import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assessB24AutoClaimEligibility, orkErrorForIneligibleAutoClaim } from "../../src/ork/b24-events/review-eligibility";

describe("b24 review auto-claim eligibility", () => {
  const pool = {
    query: async (sql: string) => {
      if (String(sql).includes("coordinator")) return { rows: [{ b24_user_id: null }] };
      if (String(sql).includes("ork_settings")) return { rows: [{ agent_b24_user_id: null }] };
      return { rows: [] };
    },
  } as never;

  it("rejects missing pretension marker", async () => {
    const r = await assessB24AutoClaimEligibility(pool, { title: "Обычная задача", responsibleB24Id: 1 });
    assert.equal(r.eligible, false);
    if (r.eligible) return;
    assert.equal(r.contextReason, "В названии нет метки претензии");
    assert.equal(r.showStaffSettingsHint, false);
    assert.equal(orkErrorForIneligibleAutoClaim(r).code, "EXECUTOR_NOT_ELIGIBLE");
  });

  it("rejects missing responsible before staff lookup", async () => {
    const r = await assessB24AutoClaimEligibility(pool, { title: "претензия клиента", responsibleB24Id: null });
    assert.equal(r.eligible, false);
    if (r.eligible) return;
    assert.equal(r.reason, "no_responsible");
    assert.equal(r.showStaffSettingsHint, true);
  });
});