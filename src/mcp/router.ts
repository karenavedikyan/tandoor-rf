import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireDatabaseReady } from "../middleware/database";
import { apiError } from "../shared/errors";
import { writeMcpAudit } from "./audit";
import { resolveMcpSession } from "./auth";
import { MCP_JSON_LIMIT, MCP_REQUEST_TIMEOUT_MS } from "./constants";
import {
  handleMcpMethod,
  jsonRpcError,
  jsonRpcOk,
  JSON_RPC_ERRORS,
  parseJsonRpcBody,
  type JsonRpcId,
  type JsonRpcRequest,
} from "./protocol";
import { checkMcpRateLimit } from "./rate-limit";
import { touchMcpTokenLastUsed } from "./tokens";
import { executeMcpTool } from "./tools/execute";

function sendApiError(res: Response, status: number, code: string, message: string): void {
  setNoStore(res);
  res.status(status).json(apiError(code, message));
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

async function auditToolCall(
  pool: Pool,
  tokenId: string,
  label: string,
  toolName: string,
  statusCode: number,
): Promise<void> {
  await writeMcpAudit(pool, {
    tokenId,
    tokenLabel: label,
    toolName,
    statusCode,
    details: {},
  });
}

async function dispatchRpc(
  pool: Pool,
  session: Awaited<ReturnType<typeof resolveMcpSession>> & { ok: true },
  req: JsonRpcRequest,
): Promise<{ status: number; body: unknown }> {
  const id: JsonRpcId = req.id ?? null;
  if (req.method === "tools/call") {
    const params = req.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return { status: 200, body: jsonRpcError(id, { code: -32602, message: "Invalid params" }) };
    }
    const p = params as Record<string, unknown>;
    const name = typeof p.name === "string" ? p.name : "";
    const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)
      ? (p.arguments as Record<string, unknown>)
      : {};
    if (!name) {
      return { status: 200, body: jsonRpcError(id, { code: -32602, message: "Tool name required" }) };
    }
    const outcome = await executeMcpTool(pool, session.session, name, args);
    if (!outcome.ok) {
      await auditToolCall(pool, session.session.token.id, session.session.token.label, name, outcome.status);
      return {
        status: 200,
        body: jsonRpcOk(id, {
          content: [{ type: "text", text: JSON.stringify(apiError(outcome.code, outcome.message)) }],
          isError: true,
        }),
      };
    }
    await auditToolCall(pool, session.session.token.id, session.session.token.label, name, 200);
    return {
      status: 200,
      body: jsonRpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(outcome.data) }],
      }),
    };
  }

  const handled = handleMcpMethod(session.session, req.method, req.params);
  if (handled.error) {
    return { status: 200, body: jsonRpcError(id, handled.error) };
  }
  if (req.method === "tools/list") {
    await writeMcpAudit(pool, {
      tokenId: session.session.token.id,
      tokenLabel: session.session.token.label,
      toolName: "tools/list",
      statusCode: 200,
    });
  }
  if (req.method === "initialize") {
    await writeMcpAudit(pool, {
      tokenId: session.session.token.id,
      tokenLabel: session.session.token.label,
      toolName: "initialize",
      statusCode: 200,
    });
  }
  return { status: 200, body: jsonRpcOk(id, handled.result) };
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

  router.post("/", (req: Request, res: Response, next: NextFunction): void => {
    void withTimeout(
      (async () => {
        const pool = getPool();
        if (!pool) {
          sendApiError(res, 503, "SERVICE_UNAVAILABLE", "База данных недоступна.");
          return;
        }
        const auth = await resolveMcpSession(pool, req.header("authorization"));
        if (!auth.ok) {
          await writeMcpAudit(pool, {
            tokenId: null,
            tokenLabel: "",
            toolName: "auth",
            statusCode: auth.status,
          });
          sendApiError(res, auth.status, auth.code, auth.message);
          return;
        }

        const rate = checkMcpRateLimit(auth.session.token.id);
        if (!rate.ok) {
          res.set("Retry-After", String(rate.retryAfterSec));
          sendApiError(res, 429, "RATE_LIMITED", "Превышен лимит запросов.");
          await writeMcpAudit(pool, {
            tokenId: auth.session.token.id,
            tokenLabel: auth.session.token.label,
            toolName: "rate_limit",
            statusCode: 429,
          });
          return;
        }

        const parsed = parseJsonRpcBody(req.body);
        if (!parsed) {
          setNoStore(res);
          res.status(400).json(jsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST));
          return;
        }
        if (parsed.method.startsWith("notifications/")) {
          setNoStore(res);
          res.status(202).end();
          void touchMcpTokenLastUsed(pool, auth.session.token.id);
          return;
        }

        const { status, body } = await dispatchRpc(pool, auth, parsed);
        void touchMcpTokenLastUsed(pool, auth.session.token.id);
        setNoStore(res);
        res.status(status).json(body);
      })(),
      MCP_REQUEST_TIMEOUT_MS,
    ).catch((error) => {
      if (error instanceof Error && error.message === "timeout") {
        sendApiError(res, 504, "SERVICE_UNAVAILABLE", "Превышено время ожидания запроса.");
        return;
      }
      next(error);
    });
  });

  return router;
}