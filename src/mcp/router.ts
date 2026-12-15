import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireDatabaseReady } from "../middleware/database";
import { apiError } from "../shared/errors";
import { prefersSseResponse } from "./accept";
import { readMcpProtocolVersionHeader, resolveEffectiveProtocolVersion } from "./headers";
import { writeMcpAudit } from "./audit";
import { resolveMcpSession } from "./auth";
import { MCP_JSON_LIMIT, MCP_REQUEST_TIMEOUT_MS, MCP_WWW_AUTHENTICATE } from "./constants";
import {
  handleMcpMethod,
  jsonRpcError,
  jsonRpcOk,
  JSON_RPC_ERRORS,
  mcpProtocolState,
  parseJsonRpcBody,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "./protocol";
import { checkMcpRateLimit } from "./rate-limit";
import { touchMcpTokenLastUsed } from "./tokens";
import { logServerError } from "../http/safe-server-error-log";
import { executeMcpTool } from "./tools/execute";

const MCP_TOOL_EXECUTION_ERROR_MESSAGE = "Не удалось выполнить инструмент.";

function sendApiError(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  if (status === 401) {
    res.set("WWW-Authenticate", MCP_WWW_AUTHENTICATE);
  }
  res.status(status).json(apiError(code, message));
}

function sendAccepted(res: Response): void {
  setNoStore(res);
  res.status(202).end();
}

function sendRpcPayload(res: Response, accept: string | undefined, status: number, payload: unknown): void {
  setNoStore(res);
  if (prefersSseResponse(accept)) {
    res.status(status);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    res.end();
    return;
  }
  res.status(status).json(payload);
}

function methodNotAllowed(res: Response, allow: string): void {
  setNoStore(res);
  res.set("Allow", allow);
  res.status(405).json(apiError("METHOD_NOT_ALLOWED", "Метод не поддерживается."));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function auditRpc(
  pool: Pool,
  tokenId: string | null,
  tokenLabel: string,
  jsonRpcMethod: string,
  statusCode: number,
  protocolVersion?: string,
): Promise<void> {
  const details: Record<string, unknown> = { jsonRpcMethod };
  if (protocolVersion) details.protocolVersion = protocolVersion;
  await writeMcpAudit(pool, {
    tokenId,
    tokenLabel,
    toolName: jsonRpcMethod.slice(0, 80),
    statusCode,
    details,
  });
}

type AuthedSession = Awaited<ReturnType<typeof resolveMcpSession>> & { ok: true };

function toolCallStructuredContent(data: unknown): Record<string, unknown> {
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return { value: data };
}

async function dispatchRpc(
  pool: Pool,
  session: AuthedSession,
  req: JsonRpcRequest,
  auditProtocolVersion?: string,
  httpReq?: Request,
): Promise<JsonRpcResponse> {
  const id: JsonRpcId = req.id ?? null;
  const protocolVersion =
    auditProtocolVersion ?? mcpProtocolState.getNegotiatedVersion(session.session.token.id);

  if (req.method === "tools/call") {
    const params = req.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return jsonRpcError(id, { code: -32602, message: "Invalid params" });
    }
    const p = params as Record<string, unknown>;
    const name = typeof p.name === "string" ? p.name : "";
    const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)
      ? (p.arguments as Record<string, unknown>)
      : {};
    if (!name) {
      return jsonRpcError(id, { code: -32602, message: "Tool name required" });
    }
    let outcome: Awaited<ReturnType<typeof executeMcpTool>>;
    try {
      outcome = await executeMcpTool(pool, session.session, name, args);
    } catch (err) {
      if (httpReq) {
        logServerError(httpReq, 500, err);
      } else {
        console.error("MCP tools/call failed", err);
      }
      await writeMcpAudit(pool, {
        tokenId: session.session.token.id,
        tokenLabel: session.session.token.label,
        toolName: name.slice(0, 80),
        statusCode: 500,
        details: { jsonRpcMethod: "tools/call", protocolVersion },
      });
      return jsonRpcOk(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify(apiError("SERVICE_UNAVAILABLE", MCP_TOOL_EXECUTION_ERROR_MESSAGE)),
          },
        ],
        isError: true,
        structuredContent: { code: "SERVICE_UNAVAILABLE", message: MCP_TOOL_EXECUTION_ERROR_MESSAGE },
      });
    }
    if (!outcome.ok) {
      await writeMcpAudit(pool, {
        tokenId: session.session.token.id,
        tokenLabel: session.session.token.label,
        toolName: name.slice(0, 80),
        statusCode: outcome.status,
        details: { jsonRpcMethod: "tools/call", protocolVersion },
      });
      return jsonRpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(apiError(outcome.code, outcome.message)) }],
        isError: true,
        structuredContent: { code: outcome.code, message: outcome.message },
      });
    }
    await writeMcpAudit(pool, {
      tokenId: session.session.token.id,
      tokenLabel: session.session.token.label,
      toolName: name.slice(0, 80),
      statusCode: 200,
      details: { jsonRpcMethod: "tools/call", protocolVersion },
    });
    return jsonRpcOk(id, {
      content: [{ type: "text", text: JSON.stringify(outcome.data) }],
      structuredContent: toolCallStructuredContent(outcome.data),
    });
  }

  const handled = handleMcpMethod(session.session, req.method, req.params);
  if (handled.error) {
    await auditRpc(
      pool,
      session.session.token.id,
      session.session.token.label,
      req.method,
      200,
      protocolVersion,
    );
    return jsonRpcError(id, handled.error);
  }

  let negotiated = protocolVersion;
  if (handled.negotiatedVersion) {
    mcpProtocolState.setNegotiatedVersion(session.session.token.id, handled.negotiatedVersion);
    negotiated = handled.negotiatedVersion;
  }

  await auditRpc(pool, session.session.token.id, session.session.token.label, req.method, 200, negotiated);
  return jsonRpcOk(id, handled.result);
}

async function handlePostMcp(req: Request, res: Response, next: NextFunction): Promise<void> {
  const pool = getPool();
  if (!pool) {
    sendApiError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
    return;
  }

  const accept = req.header("accept") ?? req.header("Accept");
  const headerProtocolVersion = readMcpProtocolVersionHeader(req);
  const auth = await resolveMcpSession(pool, req.header("authorization"));
  if (!auth.ok) {
    await auditRpc(pool, null, "", "auth", auth.status);
    sendApiError(res, auth.status, auth.code, auth.message);
    return;
  }

  const rate = checkMcpRateLimit(auth.session.token.id);
  if (!rate.ok) {
    res.set("Retry-After", String(rate.retryAfterSec));
    sendApiError(res, 429, "RATE_LIMITED", "Превышен лимит запросов.");
    await auditRpc(pool, auth.session.token.id, auth.session.token.label, "rate_limit", 429);
    return;
  }

  const effectiveProtocolVersion = resolveEffectiveProtocolVersion(
    mcpProtocolState.getNegotiatedVersion(auth.session.token.id),
    headerProtocolVersion,
  );

  const parsed = parseJsonRpcBody(req.body);
  if (parsed.kind === "invalid") {
    setNoStore(res);
    res.status(400).json(jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST));
    return;
  }

  if (parsed.kind === "client_response") {
    void touchMcpTokenLastUsed(pool, auth.session.token.id);
    sendAccepted(res);
    return;
  }

  if (parsed.kind === "notification") {
    void touchMcpTokenLastUsed(pool, auth.session.token.id);
    await auditRpc(
      pool,
      auth.session.token.id,
      auth.session.token.label,
      parsed.request.method,
      202,
      effectiveProtocolVersion,
    );
    sendAccepted(res);
    return;
  }

  if (parsed.kind === "batch") {
    if (parsed.allClientResponses || parsed.allNotifications) {
      void touchMcpTokenLastUsed(pool, auth.session.token.id);
      sendAccepted(res);
      return;
    }
    const responses: JsonRpcResponse[] = [];
    for (const message of parsed.requests) {
      if (message.id === undefined) continue;
      responses.push(await dispatchRpc(pool, auth, message, effectiveProtocolVersion, req));
    }
    void touchMcpTokenLastUsed(pool, auth.session.token.id);
    sendRpcPayload(res, accept, 200, responses);
    return;
  }

  const body = await dispatchRpc(pool, auth, parsed.request, effectiveProtocolVersion, req);
  void touchMcpTokenLastUsed(pool, auth.session.token.id);
  sendRpcPayload(res, accept, 200, body);
}

export function createMcpRouter(): express.Router {
  const router = express.Router();
  router.use(requireDatabaseReady);
  router.use(express.json({ limit: MCP_JSON_LIMIT }));
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const e = err as { type?: string; status?: number };
    if (err instanceof SyntaxError || e.type === "entity.parse.failed") {
      sendApiError(res, 400, "VALIDATION_ERROR", "Некорректный JSON.");
      return;
    }
    if (e.type === "entity.too.large" || e.status === 413) {
      sendApiError(res, 413, "VALIDATION_ERROR", "Слишком большой запрос.");
      return;
    }
    next(err);
  });

  router.options("/", (_req: Request, res: Response) => {
    setNoStore(res);
    res.set("Allow", "POST, OPTIONS");
    res.status(204).end();
  });

  router.get("/", (_req: Request, res: Response) => {
    methodNotAllowed(res, "POST");
  });

  router.delete("/", (_req: Request, res: Response) => {
    methodNotAllowed(res, "POST");
  });

  router.post("/", (req: Request, res: Response, next: NextFunction): void => {
    void withTimeout(handlePostMcp(req, res, next), MCP_REQUEST_TIMEOUT_MS).catch((error) => {
      if (error instanceof Error && error.message === "timeout") {
        sendApiError(res, 504, "SERVICE_UNAVAILABLE", "Превышено время ожидания запроса.");
        return;
      }
      next(error);
    });
  });

  return router;
}