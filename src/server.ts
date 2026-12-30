import express, { NextFunction, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { loginHandler, logoutHandler, meHandler } from "./auth/handlers";
import { JSON_BODY_LIMIT } from "./config";
import { checkReadiness } from "./db/readiness";
import { ensureAdminNotificationsSchema } from "./tan-tracker/admin-notifications-schema";
import { ensureAutomaticReceiptSchema } from "./tan-tracker/automatic-receipt-schema";
import { startAutomaticReceiptWorker } from "./tan-tracker/automatic-receipt-worker";
import { ensureApprovedTechnicalWebhooks } from "./tanbot/technical-webhook-startup";
import { closePool, getPool } from "./db/pool";
import { runOneDiagnosticJob } from "./onec-diagnostics/worker";
import { drainPendingImportJobs } from "./onec-import/worker-scheduler";
import { startNightlyExchangeScheduler } from "./onec-nightly-exchange/scheduler";
import { isTanbotTelegramEnabled } from "./tanbot-telegram/config";
import {
  isTanbotTelegramOutboxWorkerEnabled,
  startTanbotTelegramOutboxWorker,
} from "./tanbot-telegram/outbox-scheduler";
import { loadTanbotTelegramStage2Config } from "./tanbot-telegram/stage2-config";
import { setNoStore } from "./http/no-store";
import { requireAuth } from "./middleware/auth";
import { csrfOriginProtection, csrfProtection } from "./middleware/csrf";
import { requireDatabaseReady } from "./middleware/database";
import { createAccessAdminRouter, createAccessRouter } from "./access/router";
import { acceptEmployeeInviteHandler } from "./access/internal-employee-handlers";
import { createAdminClientsRouter } from "./clients/admin-onec-update-router";
import { createClientsRouter } from "./clients/router";
import { createInternalCatalogRouter } from "./internal-catalog/router";
import { internalCatalogAccess } from "./internal-catalog/access";
import { createWorkRouter } from "./work/router";
import { createLkAnalystChatRouter } from "./lk-analyst-chat/router";
import { createTanTrackerRouter } from "./tan-tracker/router";
import { createTanbotTelegramAdminRouter } from "./tanbot-telegram/admin-router";
import { createMessengerLinksAdminRouter } from "./tanbot/messenger-links-admin-router";
import { createTanbotTelegramProfileRouter } from "./tanbot-telegram/profile-router";
import { createTanbotTelegramWebhookRouter } from "./tanbot-telegram/webhook-router";
import { isTanbotMaxEnabled } from "./tanbot-max/config";
import {
  isTanbotMaxOutboxWorkerEnabled,
  startTanbotMaxOutboxWorker,
} from "./tanbot-max/outbox-scheduler";
import { loadTanbotMaxStage2Config } from "./tanbot-max/stage2-config";
import { createTanbotMaxAdminRouter } from "./tanbot-max/admin-router";
import { createTanbotMaxProfileRouter } from "./tanbot-max/profile-router";
import { createTanbotMaxWebhookRouter } from "./tanbot-max/webhook-router";
import { createMcpRouter } from "./mcp/router";
import { createOrkAgentApiRouter } from "./ork/agent-api-router";
import { createOrkB24EventsRouter } from "./ork/b24-events/router";
import { createOrkLkRouter } from "./ork/lk-router";
import { orkClaimAttachmentUploadHandler } from "./ork/claim-attachments";
import { createNotificationsRouter } from "./notifications/router";
import { createKbAgentApiRouter } from "./kb/agent-api-router";
import { createKbLkRouter, kbFileUploadHandler } from "./kb/lk-router";
import { kbAdminHtmlAccess } from "./kb/page-access";
import { startOrkAgentWebhookWorker } from "./ork/agent-webhook";
import { startB24AttachmentRetryWorker } from "./ork/b24-events/attachment-retry";
import { startOrkApprovalReminderWorker } from "./ork/reminder-scheduler";
import { startOrkClaimPurgeWorker } from "./ork/claim-lifecycle";
import { loadOrkConfig } from "./ork/config";
import { createAdminTasksRouter } from "./admin-tasks/router";
import { startAdminTasksWorker } from "./admin-tasks/worker";
import { createAgentChatAdminRouter } from "./agent-chat/admin-router";
import { createAgentChatAgentRouter } from "./agent-chat/agent-router";
import { startAgentChatWebhookWorker } from "./agent-chat/webhook";
import { stageAttachmentHandler } from "./tan-tracker/attachments";
import { publicHolderStageAttachmentHandler } from "./tan-tracker/public-holder";
import { uploadExternalWebDraftPhotoHandler } from "./tan-tracker/external-person/web-draft-handlers";
import { attachAccessContext, blockPreviewWrites } from "./access/middleware";
import { getSelfProfileHandler, patchSelfProfileHandler } from "./profile/handlers";
import { getWorkSettingsHandler, patchWorkSettingsHandler } from "./profile/work-settings-handlers";
import { changePasswordHandler } from "./profile/password-handlers";
import { botPasswordRecoveryHandler } from "./access/bot-password-recovery-handlers";
import type { RecoveryDelivery } from "./access/password-reset-service";
import { logServerError } from "./http/safe-server-error-log";
import { apiError, ERROR_CODES } from "./shared/errors";
import {
  assertTanTrackerUserTestStartup,
  shouldSkipBackgroundIntegrations,
} from "./shared/tan-tracker-user-test-runtime";
import { assertTanTrackerAttachmentsProductionBackend } from "./shared/tan-tracker-attachments-config";

const HEALTH_BODY = { status: "ok", app: "tandoor-rf" } as const;

const SAFE_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: "Bad request",
  404: "Not found",
  416: "Range not satisfiable",
  500: "Internal server error",
};

function getErrorStatus(err: unknown): number {
  if (err !== null && typeof err === "object") {
    const candidate = err as { status?: unknown; statusCode?: unknown };
    const status =
      typeof candidate.status === "number"
        ? candidate.status
        : typeof candidate.statusCode === "number"
          ? candidate.statusCode
          : undefined;

    if (typeof status === "number" && status >= 400 && status < 600) {
      return status;
    }
  }

  return 500;
}

function getSafeErrorMessage(status: number): string {
  return SAFE_ERROR_MESSAGES[status] ?? "An error occurred";
}

function isApiRequest(req: Request): boolean {
  return req.path.startsWith("/api");
}

function isStructuredApi(req: Request): boolean {
  return (
    req.path.startsWith("/api/auth") ||
    req.path.startsWith("/api/profile") ||
    req.path.startsWith("/api/clients") ||
    req.path.startsWith("/api/internal-catalog") ||
    req.path.startsWith("/api/admin/access") ||
    req.path.startsWith("/api/admin/tasks") ||
    req.path.startsWith("/api/admin/clients") ||
    req.path.startsWith("/api/access") ||
    req.path.startsWith("/api/work") ||
    req.path.startsWith("/api/tan-tracker") ||
    req.path.startsWith("/api/ork") ||
    req.path.startsWith("/api/kb") ||
    req.path.startsWith("/api/mcp") ||
    req.path.startsWith("/api/lk-analyst-chat") ||
    req.path.startsWith("/api/ready")
  );
}

function parsePort(value: string | undefined): number {
  if (value === undefined) {
    return 3000;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(
      `Invalid PORT: "${value}". Must be an integer between 1 and 65535.`,
    );
    process.exit(1);
  }

  return port;
}

function resolvePublicDir(): string {
  const bundledPublic = path.join(__dirname, "public");
  if (fs.existsSync(bundledPublic)) {
    return bundledPublic;
  }
  return path.join(__dirname, "..", "public");
}

function sendHtmlPage(res: Response, publicDir: string, filename: string): void {
  setNoStore(res);
  res.sendFile(path.join(publicDir, filename));
}

async function readyHandler(_req: Request, res: Response): Promise<void> {
  const readiness = await checkReadiness();
  setNoStore(res);
  if (!readiness.ready) {
    res.status(503).json({
      status: "not_ready",
      reason: readiness.reason,
    });
    return;
  }
  res.status(200).json({ status: "ready" });
}

export function createApp(options: { recoveryDelivery?: RecoveryDelivery } = {}): express.Application {
  const app = express();
  const publicDir = resolvePublicDir();

  app.get("/api/health", (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    res.status(200).json(HEALTH_BODY);
  });

  app.get("/api/ready", (req, res, next) => {
    void readyHandler(req, res).catch(next);
  });

  app.post(
    "/api/tan-tracker/staging-attachments",
    express.raw({ type: "*/*", limit: "11mb" }),
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    blockPreviewWrites,
    csrfOriginProtection,
    (req, res, next) => {
      void stageAttachmentHandler(req, res).catch(next);
    },
  );

  app.post(
    "/api/tan-tracker/public/holder/staging-attachments",
    express.raw({ type: "*/*", limit: "11mb" }),
    requireDatabaseReady,
    csrfOriginProtection,
    (req, res, next) => {
      void publicHolderStageAttachmentHandler(req, res).catch(next);
    },
  );

  app.post(
    "/api/tan-tracker/public/external/request/photo",
    express.raw({ type: "*/*", limit: "11mb" }),
    requireDatabaseReady,
    csrfOriginProtection,
    (req, res, next) => {
      void uploadExternalWebDraftPhotoHandler(req, res).catch(next);
    },
  );

  // ORK agent API parses its own (larger, 256 KB) JSON body after the Bearer check.
  const orkAgentApiRouter = createOrkAgentApiRouter();
  app.use("/api/ork/v1", orkAgentApiRouter);
  app.use("/api/agent-chat/v1", createAgentChatAgentRouter());
  app.use("/api/ork/agent", orkAgentApiRouter);
  app.use("/api/kb/agent", createKbAgentApiRouter());
  app.use("/api/mcp", createMcpRouter());

  app.post(
    "/api/ork/claims/:id/attachments",
    express.raw({ type: "*/*", limit: "21mb" }),
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    blockPreviewWrites,
    csrfOriginProtection,
    (req, res, next) => {
      void orkClaimAttachmentUploadHandler(req, res).catch(next);
    },
  );

  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  app.use((err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (!isStructuredApi(req)) {
      next(err);
      return;
    }

    const parserError = err as { type?: string; status?: number };
    setNoStore(res);

    if (err instanceof SyntaxError || parserError.type === "entity.parse.failed") {
      res.status(400).json(
        apiError(ERROR_CODES.VALIDATION_ERROR, "Некорректный JSON."),
      );
      return;
    }

    if (parserError.type === "entity.too.large" || parserError.status === 413) {
      res.status(413).json(
        apiError(ERROR_CODES.VALIDATION_ERROR, "Слишком большой запрос."),
      );
      return;
    }

    next(err);
  });

  const authRouter = express.Router();
  authRouter.post("/recover-password", csrfProtection, requireDatabaseReady, (req, res, next) => {
    void botPasswordRecoveryHandler("request", options.recoveryDelivery)(req, res).catch(next);
  });
  authRouter.post("/recovery-login", csrfProtection, requireDatabaseReady, (req, res, next) => {
    void botPasswordRecoveryHandler("login", options.recoveryDelivery)(req, res).catch(next);
  });
  authRouter.post(
    "/login",
    csrfProtection,
    requireDatabaseReady,
    (req, res, next) => {
      void loginHandler(req, res).catch(next);
    },
  );
  authRouter.post(
    "/accept-invite",
    csrfProtection,
    requireDatabaseReady,
    (req, res, next) => {
      void acceptEmployeeInviteHandler(req, res).catch(next);
    },
  );
  authRouter.post(
    "/logout",
    csrfProtection,
    requireDatabaseReady,
    (req, res, next) => {
      void logoutHandler(req, res).catch(next);
    },
  );
  authRouter.get(
    "/me",
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void meHandler(req, res).catch(next);
    },
  );

  const profileRouter = express.Router();
  profileRouter.get(
    "/self",
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void getSelfProfileHandler(req, res).catch(next);
    },
  );
  profileRouter.patch(
    "/self",
    csrfProtection,
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void patchSelfProfileHandler(req, res).catch(next);
    },
  );
  profileRouter.get(
    "/work-settings",
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void getWorkSettingsHandler(req, res).catch(next);
    },
  );
  profileRouter.patch(
    "/work-settings",
    csrfProtection,
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void patchWorkSettingsHandler(req, res).catch(next);
    },
  );
  profileRouter.post(
    "/change-password",
    csrfProtection,
    requireDatabaseReady,
    requireAuth,
    (req, res, next) => {
      void changePasswordHandler(req, res).catch(next);
    },
  );

  app.use("/api/auth", authRouter);
  app.use("/api/profile", profileRouter);
  app.use("/api/profile/tanbot", createTanbotTelegramProfileRouter());
  app.use("/api/profile/tanbot", createTanbotMaxProfileRouter());
  app.use("/api/tanbot-telegram/webhook", createTanbotTelegramWebhookRouter());
  app.use("/api/tanbot-max/webhook", createTanbotMaxWebhookRouter());
  app.use("/api/clients", createClientsRouter());
  app.use("/api/internal-catalog", createInternalCatalogRouter());
  app.use("/api/admin/access", createAccessAdminRouter(options.recoveryDelivery));
  app.use("/api/admin/clients", createAdminClientsRouter());
  app.use("/api/admin/tanbot-telegram", createTanbotTelegramAdminRouter());
  app.use("/api/admin/tanbot-max", createTanbotMaxAdminRouter());
  app.use("/api/admin/messenger-links", createMessengerLinksAdminRouter());
  app.use("/api/admin/tasks", createAdminTasksRouter());
  app.use("/api/admin/agent-chat", createAgentChatAdminRouter());
  app.use("/api/access", createAccessRouter());
  app.use("/api/work", createWorkRouter());
  app.use("/api/lk-analyst-chat", createLkAnalystChatRouter());
  app.use("/api/tan-tracker", createTanTrackerRouter());
  app.use("/api/notifications", createNotificationsRouter());
  const orkB24EventsRouter = createOrkB24EventsRouter();
  if (orkB24EventsRouter) app.use("/api/ork", orkB24EventsRouter);
  app.use("/api/ork", createOrkLkRouter());
  app.use("/api/kb", createKbLkRouter());

  app.post(
    "/api/kb/mine/uploads/file",
    express.raw({ type: "*/*", limit: "21mb" }),
    requireDatabaseReady,
    requireAuth,
    attachAccessContext,
    blockPreviewWrites,
    csrfOriginProtection,
    (req, res, next) => {
      void kbFileUploadHandler(req, res).catch(next);
    },
  );

  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use(express.static(publicDir));

  app.get("/", (_req: Request, res: Response) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });

  app.get("/login", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "login.html");
  });

  app.get("/change-password", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "change-password.html");
  });

  app.get("/profile", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "profile.html");
  });

  app.get("/clients", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "clients.html");
  });

  app.get("/sales", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "sales-section.html");
  });

  app.get("/clients/field-map", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "clients-field-map.html");
  });

  app.get("/clients/:guid/catalog", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "client-catalog-workspace.html");
  });
  app.get(["/internal-catalog", "/internal-catalog.html"], ...internalCatalogAccess, (_req: Request, res: Response) => {
    // Outside public: encoded/static aliases cannot bypass the admin gate.
    res.sendFile(path.resolve(__dirname, "../server/pages/internal-catalog.html"));
  });

  app.get("/clients/:guid", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "client-detail.html");
  });

  app.get("/admin/access", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "admin-access.html");
  });

  app.get("/admin/tasks", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "admin-tasks.html");
  });

  app.get("/admin/employees", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "admin-employees.html");
  });

  app.get("/admin/agent-chat", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "agent-chat.html");
  });

  app.get("/access", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "access-workspace.html");
  });

  app.get("/work", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "work.html");
  });

  app.get("/tan-tracker", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "tan-tracker.html");
  });

  app.get(["/ork", "/ork/approvals", "/ork/claims", "/ork/dash", "/ork/agents", "/ork/settings"], (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "ork.html");
  });

  app.get("/ork/chats", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "ork-chats.html");
  });

  app.get("/kb/mine", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "kb.html");
  });

  app.get(["/kb", "/kb/review"], ...kbAdminHtmlAccess, (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "kb.html");
  });

  app.get("/kb/:id", ...kbAdminHtmlAccess, (req: Request, res: Response) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id ?? "")) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    sendHtmlPage(res, publicDir, "kb-entry.html");
  });

  app.get("/messenger-links", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "messenger-links.html");
  });

  app.get("/ork/claims/:id", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "ork-claim.html");
  });

  app.get("/tan-tracker/recipient", (_req: Request, res: Response) => {
    sendHtmlPage(res, publicDir, "tan-tracker-recipient.html");
  });

  app.use(
    (err: unknown, req: Request, res: Response, next: NextFunction): void => {
      if (res.headersSent) {
        next(err);
        return;
      }

      const status = getErrorStatus(err);

      if (status >= 500) {
        logServerError(req, status, err);
      }

      if (isStructuredApi(req)) {
        setNoStore(res);
        if (status >= 500) {
          res.status(503).json(
            apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "Внутренняя ошибка сервера."),
          );
          return;
        }
        res.status(status).json(
          apiError(ERROR_CODES.VALIDATION_ERROR, getSafeErrorMessage(status)),
        );
        return;
      }

      if (isApiRequest(req)) {
        if (status >= 500) {
          setNoStore(res);
          res.status(status).json(
            apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "Внутренняя ошибка сервера."),
          );
          return;
        }
        res.status(status).json({ error: getSafeErrorMessage(status) });
        return;
      }

      res.status(status).type("text/plain").send(getSafeErrorMessage(status));
    },
  );

  return app;
}

let stopTanbotOutboxWorker: (() => void) | null = null;
let stopTanbotMaxOutboxWorker: (() => void) | null = null;
let stopAutomaticReceiptWorker: (() => void) | null = null;
let stopOrkAgentWebhookWorker: (() => void) | null = null;
let stopB24AttachmentRetryWorker: (() => void) | null = null;
let stopOrkApprovalReminderWorker: (() => void) | null = null;
let stopOrkClaimPurgeWorker: (() => void) | null = null;
let stopAdminTasksWorker: (() => void) | null = null;
let stopAgentChatWebhookWorker: (() => void) | null = null;

/** 1C / Bitrix background chain (isolated from Tanbot workers). */
export async function runOneCBackgroundIntegrationStartup(
  pool: NonNullable<ReturnType<typeof getPool>>,
): Promise<void> {
  const diagnosticStatus = await runOneDiagnosticJob(pool);
  if (diagnosticStatus !== "idle") console.log(`1C diagnostic job: ${diagnosticStatus}`);
  await drainPendingImportJobs();
  startNightlyExchangeScheduler(process.env);
}

/** Telegram / MAX outbox workers (isolated from 1C init). */
export async function runTanbotBackgroundIntegrationStartup(
  pool: NonNullable<ReturnType<typeof getPool>>,
): Promise<void> {
  if (isTanbotTelegramEnabled() && isTanbotTelegramOutboxWorkerEnabled()) {
    const loaded = loadTanbotTelegramStage2Config();
    if (loaded.ok) {
      stopTanbotOutboxWorker = startTanbotTelegramOutboxWorker(pool, loaded.config).stop;
      console.log("Tanbot Telegram outbox worker enabled");
    }
  }
  if (isTanbotMaxEnabled() && isTanbotMaxOutboxWorkerEnabled()) {
    const loadedMax = loadTanbotMaxStage2Config();
    if (loadedMax.ok) {
      stopTanbotMaxOutboxWorker = startTanbotMaxOutboxWorker(pool, loadedMax.config).stop;
      console.log("Tanbot MAX outbox worker enabled");
    }
  }
}

export function scheduleBackgroundIntegrationsAfterListen(): void {
  if (shouldSkipBackgroundIntegrations()) {
    console.log("tt56 user-test: background 1C/Bitrix workers skipped");
    return;
  }
  const pool = getPool();
  if (!pool) return;

  void runOneCBackgroundIntegrationStartup(pool).catch(() =>
    console.error("1C background workers unavailable"),
  );
  void runTanbotBackgroundIntegrationStartup(pool).catch(() =>
    console.error("Tanbot background workers unavailable"),
  );
}

export function startServer(): ReturnType<express.Application["listen"]> {
  assertTanTrackerUserTestStartup();
  assertTanTrackerAttachmentsProductionBackend();
  const port = parsePort(process.env.PORT);
  const app = createApp();

  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on 0.0.0.0:${port}`);
    scheduleBackgroundIntegrationsAfterListen();
    const pool = getPool();
    if (pool) {
      stopAutomaticReceiptWorker=startAutomaticReceiptWorker(pool).stop;
      const ork = loadOrkConfig();
      if (ork.enabled && ork.webhookWorkerEnabled) {
        stopOrkAgentWebhookWorker = startOrkAgentWebhookWorker(pool).stop;
        stopB24AttachmentRetryWorker = startB24AttachmentRetryWorker(pool).stop;
        console.log("ORK agent webhook worker enabled");
      }
      if (ork.enabled && ork.reminderWorkerEnabled) {
        stopOrkApprovalReminderWorker = startOrkApprovalReminderWorker(pool).stop;
        console.log("ORK approval reminder worker enabled");
      }
      if (ork.enabled) {
        stopOrkClaimPurgeWorker = startOrkClaimPurgeWorker(pool).stop;
        console.log("ORK claim purge worker enabled");
      }
      stopAdminTasksWorker = startAdminTasksWorker(pool).stop;
      console.log("Admin tasks worker enabled");
      stopAgentChatWebhookWorker = startAgentChatWebhookWorker(pool).stop;
      console.log("Agent chat webhook worker enabled");
      void ensureApprovedTechnicalWebhooks(pool).catch(() =>
        console.error("Technical bot webhook: startup verification failed"),
      );
    }
  });

  process.on("SIGTERM", () => {
    console.log("SIGTERM received, shutting down gracefully...");
    stopTanbotOutboxWorker?.();
    stopTanbotMaxOutboxWorker?.();
    stopAutomaticReceiptWorker?.();
    stopOrkAgentWebhookWorker?.();
    stopB24AttachmentRetryWorker?.();
    stopOrkApprovalReminderWorker?.();
    stopOrkClaimPurgeWorker?.();
    stopAdminTasksWorker?.();
    stopAgentChatWebhookWorker?.();
    server.close(() => {
      void closePool()
        .catch(() => undefined)
        .finally(() => {
          console.log("HTTP server closed.");
          process.exit(0);
        });
    });
  });

  return server;
}

if (require.main === module) {
  // Preserve the existing isolation/backend guards before any startup database
  // mutation, including when a user-test process points at a forbidden target.
  assertTanTrackerUserTestStartup();
  assertTanTrackerAttachmentsProductionBackend();
  const pool = getPool();
  const schemaReady = pool
    ? ensureAdminNotificationsSchema(pool).then(({ applied }) => {
        console.log(`Admin track notifications schema ready; applied=${applied}`);
      })
      .then(()=>ensureAutomaticReceiptSchema(pool))
    : Promise.resolve();
  void schemaReady.then(() => startServer()).catch(async (error: unknown) => {
    const code = typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/.test(error.code)
      ? error.code : "SCHEMA_INIT_FAILED";
    // No SQL text, connection strings, personal data or database error detail.
    console.error(`Production schema initialization failed; code=${code}`);
    await closePool().catch(() => undefined);
    process.exitCode = 1;
  });
}
