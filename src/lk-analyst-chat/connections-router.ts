import express from "express";
import type { Pool } from "pg";
import { attachAccessContext, type AccessRequest } from "../access/middleware";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { requireAuth } from "../middleware/auth";
import { csrfOriginProtection } from "../middleware/csrf";
import { requireDatabaseReady } from "../middleware/database";
import { requireAdmin } from "../middleware/require-admin";
import { writeMcpAudit } from "../mcp/audit";
import { apiError, ERROR_CODES } from "../shared/errors";
import {
  isLkAnalystChatSecretConfigured,
  missingSecretUserMessage,
} from "./connection-crypto";
import { isForeignLkAnalystChatDataTransfer } from "./connection-foreign";
import { parseConnectionSaveBody } from "./connection-input";
import {
  activateLkAnalystChatConnection,
  disableLkAnalystChatConnection,
  listLkAnalystChatConnections,
  saveLkAnalystChatConnection,
} from "./connection-store";
import { verifyLkAnalystChatConnection } from "./connection-verify";
import { lkChatAuditLabel } from "./session";

async function auditConnection(
  pool: Pool,
  label: string,
  action: string,
  statusCode: number,
  details?: Record<string, unknown>,
): Promise<void> {
  await writeMcpAudit(pool, {
    tokenId: null,
    tokenLabel: label,
    toolName: action,
    statusCode,
    details: { channel: "lk-chat-admin", ...details },
  });
}

export function createLkAnalystChatConnectionsRouter(): express.Router {
  const router = express.Router();
  const adminChain = [
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    requireAdmin,
  ] as const;

  router.get("/", ...adminChain, (req: AccessRequest, res, next) => {
    void (async () => {
      const pool = getPool();
      if (!pool) {
        setNoStore(res);
        res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
        return;
      }
      const secretConfigured = isLkAnalystChatSecretConfigured();
      const connections = secretConfigured ? await listLkAnalystChatConnections(pool) : [];
      setNoStore(res);
      res.status(200).json({
        secretConfigured,
        secretMessage: secretConfigured ? null : missingSecretUserMessage(),
        connections,
      });
    })().catch(next);
  });

  router.post(
    "/save",
    express.json({ limit: "16kb" }),
    csrfOriginProtection,
    ...adminChain,
    (req: AccessRequest, res, next) => {
      void (async () => {
        if (!isLkAnalystChatSecretConfigured()) {
          setNoStore(res);
          res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, missingSecretUserMessage()));
          return;
        }
        const pool = getPool();
        const context = req.accessContext;
        if (!pool || !context) {
          setNoStore(res);
          res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
          return;
        }
        const parsed = parseConnectionSaveBody(req.body);
        if (!parsed.ok) {
          setNoStore(res);
          res.status(400).json(apiError(ERROR_CODES.VALIDATION_ERROR, parsed.message));
          return;
        }

        const auditLabel = lkChatAuditLabel(context);
        await auditConnection(pool, auditLabel, "lk_chat_connection_verify", 200, {
          type: parsed.type,
          foreignTransfer: isForeignLkAnalystChatDataTransfer(parsed.type, parsed.apiUrl),
        });

        const verifyError = await verifyLkAnalystChatConnection({
          pool,
          accessContext: context,
          type: parsed.type,
          apiUrl: parsed.apiUrl,
          apiKey: parsed.apiKey,
          model: parsed.model,
        });
        if (verifyError) {
          await auditConnection(pool, auditLabel, "lk_chat_connection_verify", 422, {
            type: parsed.type,
            ok: false,
          });
          setNoStore(res);
          res.status(422).json(apiError(ERROR_CODES.VALIDATION_ERROR, verifyError));
          return;
        }

        const saved = await saveLkAnalystChatConnection(pool, {
          type: parsed.type,
          label: parsed.label,
          apiUrl: parsed.apiUrl,
          model: parsed.model,
          apiKey: parsed.apiKey,
          createdByUserId: context.userId,
          replaceConnectionId: parsed.replaceConnectionId,
        });

        await auditConnection(pool, auditLabel, parsed.replaceConnectionId
          ? "lk_chat_connection_replace"
          : "lk_chat_connection_save", 200, {
          connectionId: saved.id,
          type: saved.type,
          active: saved.isActive,
        });

        setNoStore(res);
        res.status(200).json({ connection: saved });
      })().catch(next);
    },
  );

  router.post(
    "/:id/activate",
    csrfOriginProtection,
    ...adminChain,
    (req: AccessRequest, res, next) => {
      void (async () => {
        const pool = getPool();
        const context = req.accessContext;
        if (!pool || !context) {
          setNoStore(res);
          res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
          return;
        }
        const id = String(req.params.id ?? "");
        const updated = await activateLkAnalystChatConnection(pool, id);
        if (!updated) {
          setNoStore(res);
          res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Подключение не найдено."));
          return;
        }
        await auditConnection(pool, lkChatAuditLabel(context), "lk_chat_connection_activate", 200, {
          connectionId: updated.id,
          type: updated.type,
        });
        setNoStore(res);
        res.status(200).json({ connection: updated });
      })().catch(next);
    },
  );

  router.post(
    "/:id/disable",
    csrfOriginProtection,
    ...adminChain,
    (req: AccessRequest, res, next) => {
      void (async () => {
        const pool = getPool();
        const context = req.accessContext;
        if (!pool || !context) {
          setNoStore(res);
          res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
          return;
        }
        const id = String(req.params.id ?? "");
        const updated = await disableLkAnalystChatConnection(pool, id);
        if (!updated) {
          setNoStore(res);
          res.status(404).json(apiError(ERROR_CODES.NOT_FOUND, "Подключение не найдено."));
          return;
        }
        await auditConnection(pool, lkChatAuditLabel(context), "lk_chat_connection_disable", 200, {
          connectionId: updated.id,
          type: updated.type,
        });
        setNoStore(res);
        res.status(200).json({ connection: updated });
      })().catch(next);
    },
  );

  return router;
}