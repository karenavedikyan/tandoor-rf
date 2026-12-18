import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { Response } from "express";
import { createBitrixMockPinnedRequest, sampleWebhookConfig } from "../helpers/bitrix24-mock-fetch";
import {
  executePinnedHttpsRequest,
  setHttpsRequestImplForTests,
} from "../../src/bitrix24/pinned-request";
import { createSafePortalResolver } from "../helpers/bitrix24-mock-fetch";
import { OperationDeadline } from "../../src/bitrix24/deadline";
import { isAllowedB24FileMime, streamB24FileToResponse } from "../../src/ork/b24-events/files";
import { setOrkB24ReadPinnedRequestForTests } from "../../src/ork/b24-events/b24-read";
import type { IncomingMessage } from "node:http";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0xff, 0x00, 0x0a]);

describe("ork b24 file binary", () => {
  afterEach(() => {
    setOrkB24ReadPinnedRequestForTests(undefined);
    setHttpsRequestImplForTests(null);
    delete process.env.BITRIX24_ENABLED;
    delete process.env.BITRIX24_WEBHOOK_URL;
  });

  it("rejects image/svg+xml", () => {
    assert.equal(isAllowedB24FileMime("image/svg+xml"), false);
    assert.equal(isAllowedB24FileMime("image/png"), true);
  });

  it("executePinnedHttpsRequest binary mode preserves bytes", async () => {
    const raw = PNG_BYTES;
    setHttpsRequestImplForTests((_opts, callback) => {
      const handlers: Record<string, Array<(arg?: Buffer) => void>> = { data: [], end: [] };
      const res = {
        statusCode: 200,
        headers: {},
        on(ev: string, fn: (c?: Buffer) => void) {
          handlers[ev]?.push(fn);
          if (ev === "end") {
            setImmediate(() => {
              for (const h of handlers.data) h(raw);
              for (const h of handlers.end) h();
            });
          }
        },
        destroy() {},
      } as unknown as IncomingMessage;
      callback(res);
      return { on() {}, write() {}, end() {}, destroy() {} } as never;
    });
    const pinned = await createSafePortalResolver()("example.bitrix24.ru", OperationDeadline.fromDuration(5000));
    const result = await executePinnedHttpsRequest({
      url: new URL("https://example.bitrix24.ru/file.bin"),
      pinned: pinned[0]!,
      method: "GET",
      headers: {},
      body: "",
      timeoutMs: 5000,
      maxResponseBytes: 65536,
      responseBody: "binary",
    });
    assert.ok(result.bodyBuffer);
    assert.deepEqual([...result.bodyBuffer!], [...PNG_BYTES]);
  });

  for (const [label, bytes, mime, fileId] of [
    ["PNG", PNG_BYTES, "image/png", "png-5002"],
    ["PDF", PDF_BYTES, "application/pdf", "pdf-5003"],
  ] as const) {
    it(`streamB24FileToResponse returns exact ${label} bytes`, async () => {
      process.env.BITRIX24_ENABLED = "true";
      process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
      const config = sampleWebhookConfig();
      const downloadUrl = `https://example.bitrix24.ru/disk/download/${fileId}`;
      const { pinnedRequest } = createBitrixMockPinnedRequest({
        [`${config.webhookBaseUrl}disk.file.get`]: () => ({
          body: {
            result: {
              ID: fileId,
              NAME: `sample.${label === "PNG" ? "png" : "pdf"}`,
              SIZE: String(bytes.length),
              CONTENT_TYPE: mime,
              DOWNLOAD_URL: downloadUrl,
            },
          },
        }),
        [downloadUrl]: { bodyBuffer: bytes },
      });
      setOrkB24ReadPinnedRequestForTests(pinnedRequest);

      let sent: Buffer | undefined;
      const res = {
        headersSent: false,
        statusCode: 0,
        setHeader() {},
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        send(body: Buffer) {
          sent = body;
        },
      } as unknown as Response;

      const out = await streamB24FileToResponse(res, fileId);
      assert.equal(out.status, 200);
      assert.ok(sent);
      assert.deepEqual([...sent!], [...bytes]);
    });
  }
});