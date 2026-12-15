import express, { type Response } from "express";
import type { Pool } from "pg";
import { attachAccessContext, type AccessRequest } from "../access/middleware";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth } from "../middleware/auth";
import { csrfOriginProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { apiError, ERROR_CODES } from "../shared/errors";
import { canUseLkAnalystChat } from "./access";
import { loadLkAnalystChatConfig } from "./config";
import { createLkAnalystChatConnectionsRouter } from "./connections-router";
import { credentialsFromLkAnalystConfig } from "./run";
import { getLkAnalystChatProvider } from "./provider";
import { isLkAnalystChatSecretConfigured } from "./connection-crypto";
import { isResolvedLkAnalystChatConfigured, resolveLkAnalystChatConfig } from "./resolve-config";
import { checkLkAnalystChatRateLimit } from "./rate-limit";
import { normalizeClientHistory } from "./history";
import { listReadOnlyAnalystToolNames, runLkAnalystChatTurn } from "./run";
import { writeMcpAudit } from "../mcp/audit";
import { lkChatAuditLabel } from "./session";

function featureMissing(res: Response): void {
  setNoStore(res);
  res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Функция недоступна."));
}

function writeSse(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function createLkAnalystChatRouter(): express.Router {
  const router = express.Router();
  router.use("/connections", createLkAnalystChatConnectionsRouter());

  router.get(
    "/status",
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    (req: AccessRequest, res, next) => {
      void (async () => {
        const config = loadLkAnalystChatConfig();
        if (!config.enabled) {
          featureMissing(res);
          return;
        }
        const context = req.accessContext;
        if (!context || !canUseLkAnalystChat(context)) {
          setNoStore(res);
          res.status(403).json(apiError(ERROR_CODES.FORBIDDEN, "Нет доступа к чату аналитика."));
          return;
        }
        const canManageConnections =
          context.role === "admin" && isLkAnalystChatSecretConfigured();
        setNoStore(res);
        res.status(200).json({
          enabled: true,
          tools: listReadOnlyAnalystToolNames(context),
          canManageConnections,
          connectionsSecretMissing:
            context.role === "admin" && !isLkAnalystChatSecretConfigured(),
        });
      })().catch(next);
    },
  );

  router.post(
    "/message",
    express.json({ limit: "32kb" }),
    csrfOriginProtection,
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    (req: AccessRequest, res, next) => {
      void (async () => {
        const config = loadLkAnalystChatConfig();
        if (!config.enabled) {
          featureMissing(res);
          return;
        }

        const context = req.accessContext;
        if (!context || !canUseLkAnalystChat(context)) {
          setNoStore(res);
          res.status(403).json(apiError(ERROR_CODES.FORBIDDEN, "Нет доступа к чату аналитика."));
          return;
        }

        const pool: Pool | null = getPool();
        const resolved = await resolveLkAnalystChatConfig(pool, process.env);
        if (!isResolvedLkAnalystChatConfigured(resolved)) {
          setNoStore(res);
          res.status(503).json(
            apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "Чат аналитика временно не настроен."),
          );
          return;
        }

        const runtimeConfig = resolved.config;
        if (!pool) {
          setNoStore(res);
          res.status(503).json(
            apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."),
          );
          return;
        }

        const rate = checkLkAnalystChatRateLimit(context.userId, runtimeConfig.rateLimitPerMinute);
        if (!rate.ok) {
          setNoStore(res);
          res.set("Retry-After", String(rate.retryAfterSec));
          await writeMcpAudit(pool, {
            tokenId: null,
            tokenLabel: lkChatAuditLabel(context),
            toolName: "lk_chat_rate_limit",
            statusCode: 429,
            details: { channel: "lk-chat" },
          });
          res.status(429).json(apiError(ERROR_CODES.RATE_LIMITED, "Слишком много запросов. Подождите немного."));
          return;
        }

        const body = req.body as { message?: unknown; history?: unknown };
        const message = typeof body?.message === "string" ? body.message.trim() : "";
        const history = normalizeClientHistory(body?.history);
        if (!message) {
          setNoStore(res);
          res.status(400).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Введите сообщение."));
          return;
        }
        if (message.length > runtimeConfig.maxUserMessageChars) {
          setNoStore(res);
          res.status(400).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Слишком длинное сообщение."));
          return;
        }

        setNoStore(res);
        res.status(200);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        const provider = getLkAnalystChatProvider(runtimeConfig.provider);
        const credentials = credentialsFromLkAnalystConfig(runtimeConfig);

        try {
          for await (const event of runLkAnalystChatTurn({
            pool,
            accessContext: context,
            userMessage: message,
            history,
            config: runtimeConfig,
            provider,
            credentials,
          })) {
            if (event.type === "delta") {
              writeSse(res, "delta", { text: event.text });
            } else if (event.type === "tool") {
              writeSse(res, "tool", { name: event.name });
            } else if (event.type === "error") {
              writeSse(res, "error", { message: event.message });
            } else if (event.type === "done") {
              writeSse(res, "done", {});
            }
          }
        } catch {
          writeSse(res, "error", { message: "Не удалось получить ответ. Повторите позже." });
        }

        res.end();
      })().catch(next);
    },
  );

  return router;
}