import { request } from "undici";
import { loadLkAnalystChatConfig } from "./config";
import {
  appendEvoSseChunks,
  evoAnswerTextDelta,
  evoDialogIdFromPayload,
  evoFailureMessage,
  evoToolNameFromCalled,
  parseEvoSseBlocks,
} from "./provider-evo-sse";
import {
  lkAnalystEvoHttpErrorMessage,
  lkAnalystEvoStreamFailureMessage,
  parseEvoJsonErrorCode,
} from "./provider-evo-errors";
import type { LkAnalystChatProvider, LkAnalystStreamChunk } from "./provider";

function evoChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  return `${trimmed}/v1/chat`;
}

export const evoLkAnalystChatProvider: LkAnalystChatProvider = {
  async *streamTurn(input) {
    const meta = input.meta;
    if (!meta || meta.kind !== "evo") {
      yield { type: "turn_complete", turn: { kind: "message", content: "" } };
      return;
    }

    const config = loadLkAnalystChatConfig();
    const evoApiUrl = input.credentials?.apiUrl ?? config.evoApiUrl;
    const evoApiKey = input.credentials?.apiKey ?? config.evoApiKey;
    if (!evoApiUrl || !evoApiKey) {
      yield { type: "turn_complete", turn: { kind: "message", content: "" } };
      return;
    }

    const body: Record<string, unknown> = {
      user_id: meta.userId,
      text: meta.text,
      stream: true,
    };
    if (meta.dialogId) body.dialog_id = meta.dialogId;

    let res;
    try {
      res = await request(evoChatEndpoint(evoApiUrl), {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${evoApiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error(lkAnalystEvoHttpErrorMessage(0, null));
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const errText = await res.body.text();
      const code = parseEvoJsonErrorCode(errText);
      throw new Error(lkAnalystEvoHttpErrorMessage(res.statusCode, code));
    }

    let buffer = "";
    let text = "";
    let failed = false;

    for await (const chunk of res.body) {
      buffer = appendEvoSseChunks(buffer, chunk.toString("utf8"));
      const parsed = parseEvoSseBlocks(buffer);
      buffer = parsed.remainder;

      for (const event of parsed.events) {
        const chunks = mapEvoEvent(event.name, event.data, () => text, (t) => {
          text = t;
        });
        for (const c of chunks) {
          if (c.type === "provider_error") failed = true;
          yield c;
        }
        if (failed) return;
      }
    }

    if (buffer.trim()) {
      const parsed = parseEvoSseBlocks(`${buffer}\n\n`);
      for (const event of parsed.events) {
        const chunks = mapEvoEvent(event.name, event.data, () => text, (t) => {
          text = t;
        });
        for (const c of chunks) {
          if (c.type === "provider_error") failed = true;
          yield c;
        }
        if (failed) return;
      }
    }

    yield { type: "turn_complete", turn: { kind: "message", content: text } };
  },
};

function mapEvoEvent(
  name: string,
  data: unknown,
  getText: () => string,
  setText: (value: string) => void,
): LkAnalystStreamChunk[] {
  if (name === "generation.started") {
    const dialogId = evoDialogIdFromPayload(data);
    return dialogId ? [{ type: "dialog_id", dialogId }] : [];
  }
  if (name === "answer.delta") {
    const piece = evoAnswerTextDelta(data);
    if (!piece) return [];
    setText(getText() + piece);
    return [{ type: "text_delta", text: piece }];
  }
  if (name === "answer.replaced") {
    const full = evoAnswerTextDelta(data);
    if (!full) return [];
    setText(full);
    return [{ type: "text_delta", text: full }];
  }
  if (name === "tool.called") {
    const tool = evoToolNameFromCalled(data);
    if (!tool) return [];
    return [{ type: "tool_reported", name: tool }];
  }
  if (name === "generation.finished") {
    const dialogId = evoDialogIdFromPayload(data);
    return dialogId ? [{ type: "dialog_id", dialogId }] : [];
  }
  if (name === "generation.failed") {
    const code = evoFailureMessage(data);
    return [{ type: "provider_error", message: lkAnalystEvoStreamFailureMessage(code) }];
  }
  return [];
}