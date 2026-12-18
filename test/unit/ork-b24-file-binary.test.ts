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
import {
  B24_FILE_MAX_BYTES,
  isAllowedB24FileMime,
  mimeFromB24FileName,
  resolveB24DownloadMime,
  streamB24FileToResponse,
} from "../../src/ork/b24-events/files";
import { setOrkB24ReadPinnedRequestForTests } from "../../src/ork/b24-events/b24-read";
import type { IncomingMessage } from "node:http";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0xff, 0x00, 0x0a]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const EXE_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

function mockRes(): { res: Response; sent?: Buffer; contentType?: string } {
  const state: { sent?: Buffer; contentType?: string } = {};
  const res = {
    headersSent: false,
    statusCode: 0,
    setHeader(name: string, value: string) {
      if (name.toLowerCase() === "content-type") state.contentType = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(body: Buffer) {
      state.sent = body;
    },
  } as unknown as Response;
  return { res, get sent() { return state.sent; }, get contentType() { return state.contentType; } };
}

function setupStreamMock(opts: {
  fileId: string;
  name: string;
  bytes: Buffer;
  contentType?: string;
  size?: number;
}): { res: Response; sent?: Buffer; contentType?: string } {
  process.env.BITRIX24_ENABLED = "true";
  process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
  const config = sampleWebhookConfig();
  const downloadUrl = `https://example.bitrix24.ru/disk/download/${opts.fileId}`;
  const result: Record<string, unknown> = {
    ID: opts.fileId,
    NAME: opts.name,
    SIZE: String(opts.size ?? opts.bytes.length),
    DOWNLOAD_URL: downloadUrl,
  };
  if (opts.contentType !== undefined) result.CONTENT_TYPE = opts.contentType;
  const { pinnedRequest } = createBitrixMockPinnedRequest({
    [`${config.webhookBaseUrl}disk.file.get`]: () => ({ body: { result } }),
    [downloadUrl]: { bodyBuffer: opts.bytes },
  });
  setOrkB24ReadPinnedRequestForTests(pinnedRequest);
  return mockRes();
}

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

  it("mimeFromB24FileName maps allowed extensions only", () => {
    assert.equal(mimeFromB24FileName("doc.pdf"), "application/pdf");
    assert.equal(mimeFromB24FileName("photo.JPEG"), "image/jpeg");
    assert.equal(mimeFromB24FileName("run.exe"), null);
    assert.equal(mimeFromB24FileName("page.html"), null);
    assert.equal(mimeFromB24FileName("vector.svg"), null);
  });

  it("resolveB24DownloadMime falls back to file name", () => {
    assert.equal(resolveB24DownloadMime(undefined, "a.pdf"), "application/pdf");
    assert.equal(resolveB24DownloadMime("application/octet-stream", "a.jpg"), "image/jpeg");
    assert.equal(resolveB24DownloadMime("image/png", "ignored.bin"), "image/png");
    assert.equal(resolveB24DownloadMime("application/octet-stream", "bad.exe"), null);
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

  for (const [label, bytes, mime, fileId, ext] of [
    ["PNG", PNG_BYTES, "image/png", "png-5002", "png"],
    ["PDF", PDF_BYTES, "application/pdf", "pdf-5003", "pdf"],
    ["JPEG", JPEG_BYTES, "image/jpeg", "jpg-5004", "jpg"],
  ] as const) {
    it(`streamB24FileToResponse returns exact ${label} bytes`, async () => {
      const mock = setupStreamMock({
        fileId,
        name: `sample.${ext}`,
        bytes,
        contentType: mime,
      });
      const out = await streamB24FileToResponse(mock.res, fileId);
      assert.equal(out.status, 200);
      assert.ok(mock.sent);
      assert.deepEqual([...mock.sent!], [...bytes]);
      assert.equal(mock.contentType, mime);
    });
  }

  it("streamB24FileToResponse infers PDF without CONTENT_TYPE", async () => {
    const fileId = "pdf-no-ct";
    const mock = setupStreamMock({ fileId, name: "report.pdf", bytes: PDF_BYTES });
    const out = await streamB24FileToResponse(mock.res, fileId);
    assert.equal(out.status, 200);
    assert.equal(mock.contentType, "application/pdf");
    assert.deepEqual([...mock.sent!], [...PDF_BYTES]);
  });

  it("streamB24FileToResponse infers JPEG from octet-stream + extension", async () => {
    const fileId = "jpg-octet";
    const mock = setupStreamMock({
      fileId,
      name: "scan.jpeg",
      bytes: JPEG_BYTES,
      contentType: "application/octet-stream",
    });
    const out = await streamB24FileToResponse(mock.res, fileId);
    assert.equal(out.status, 200);
    assert.equal(mock.contentType, "image/jpeg");
  });

  it("streamB24FileToResponse rejects disallowed extensions", async () => {
    for (const [name, contentType] of [
      ["virus.exe", "application/octet-stream"],
      ["page.html", undefined],
      ["vector.svg", "image/svg+xml"],
    ] as const) {
      const fileId = `bad-${name}`;
      const mock = setupStreamMock({
        fileId,
        name,
        bytes: Buffer.from("x"),
        contentType,
      });
      const out = await streamB24FileToResponse(mock.res, fileId);
      assert.equal(out.status, 415);
      assert.equal(out.code, "UNSUPPORTED_MEDIA");
    }
  });

  it("streamB24FileToResponse rejects pdf name with exe bytes", async () => {
    const fileId = "fake-pdf";
    const mock = setupStreamMock({
      fileId,
      name: "invoice.pdf",
      bytes: EXE_BYTES,
      contentType: "application/pdf",
    });
    const out = await streamB24FileToResponse(mock.res, fileId);
    assert.equal(out.status, 415);
    assert.equal(out.code, "UNSUPPORTED_MEDIA");
    assert.equal(mock.sent, undefined);
  });

  it("streamB24FileToResponse rejects oversized file before download", async () => {
    const fileId = "big-pdf";
    const mock = setupStreamMock({
      fileId,
      name: "huge.pdf",
      bytes: PDF_BYTES,
      contentType: "application/pdf",
      size: B24_FILE_MAX_BYTES + 1,
    });
    const out = await streamB24FileToResponse(mock.res, fileId);
    assert.equal(out.status, 413);
    assert.equal(out.code, "FILE_TOO_LARGE");
  });
});