import type { RequestHandler } from "express";
import { attachAccessContext, type AccessRequest } from "../access/middleware";
import { canReadClientsApi } from "../access/policy";
import { requireAuth } from "../middleware/auth";
import { requireDatabaseReady } from "../middleware/database";
import { setNoStore } from "../http/no-store";

/** HTML browse/review/entry cards — only administrator; others go to the LK home route. */
export const kbAdminHtmlAccess: RequestHandler[] = [
  (_req, res, next) => {
    setNoStore(res);
    next();
  },
  requireDatabaseReady,
  requireAuth,
  attachAccessContext,
  (req: AccessRequest, res, next) => {
    if (req.authUser?.role !== "admin") {
      const home =
        req.accessContext && canReadClientsApi(req.accessContext) ? "/clients" : "/profile";
      res.redirect(302, home);
      return;
    }
    next();
  },
];