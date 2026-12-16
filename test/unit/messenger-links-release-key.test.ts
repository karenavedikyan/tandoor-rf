import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

describe("messenger-links release key material", () => {
  const envSnapshot = {
    NODE_ENV: process.env.NODE_ENV,
    MESSENGER_LINKS_RELEASE_SECRET: process.env.MESSENGER_LINKS_RELEASE_SECRET,
    TT_OTP_PEPPER: process.env.TT_OTP_PEPPER,
  };

  afterEach(() => {
    process.env.NODE_ENV = envSnapshot.NODE_ENV;
    if (envSnapshot.MESSENGER_LINKS_RELEASE_SECRET === undefined) {
      delete process.env.MESSENGER_LINKS_RELEASE_SECRET;
    } else {
      process.env.MESSENGER_LINKS_RELEASE_SECRET = envSnapshot.MESSENGER_LINKS_RELEASE_SECRET;
    }
    if (envSnapshot.TT_OTP_PEPPER === undefined) {
      delete process.env.TT_OTP_PEPPER;
    } else {
      process.env.TT_OTP_PEPPER = envSnapshot.TT_OTP_PEPPER;
    }
  });

  it("in production uses TT_OTP_PEPPER when dedicated secret is unset", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.MESSENGER_LINKS_RELEASE_SECRET;
    process.env.TT_OTP_PEPPER = "production-handoff-pepper-ok";
    const mod = await import("../../src/tanbot/messenger-links-release-key");
    assert.equal(mod.messengerLinksReleaseKeysAvailable(), true);
    const token = mod.encodeMessengerLinkReleaseKey({ channel: "max", messengerUserId: "88001001" });
    assert.equal(mod.decodeMessengerLinkReleaseKey(token)?.messengerUserId, "88001001");
  });

  it("in production returns unavailable without both secrets", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.MESSENGER_LINKS_RELEASE_SECRET;
    delete process.env.TT_OTP_PEPPER;
    const mod = await import("../../src/tanbot/messenger-links-release-key");
    assert.equal(mod.messengerLinksReleaseKeysAvailable(), false);
    assert.throws(
      () => mod.encodeMessengerLinkReleaseKey({ channel: "max", messengerUserId: "88001001" }),
      (err: Error & { http?: number }) => err.http === 503,
    );
  });
});