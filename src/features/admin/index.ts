import type { Express } from "express";
import type { AdminStore } from "../../database/admin-store.port.js";
import {
  createAdminAuth,
  type AdminAuthConfig,
  type AdminHandleLookup,
  type AdminOAuthAdapter,
} from "./auth.js";
import {
  createAdminOperations,
  type AdminOperationsDependencies,
} from "./operations.js";
import { mountAdminPages } from "./pages.js";
import { mountAdminXrpcRoutes } from "./xrpc-routes.js";

export interface MountAdminFeatureOptions extends Omit<
  AdminOperationsDependencies,
  "resolveHandle"
> {
  app: Express;
  config: AdminAuthConfig &
    AdminOperationsDependencies["config"] & {
      handleDomains?: string[];
      inviteCodeRequired?: boolean;
    };
  adminStore: AdminStore;
  oauthAdapter?: AdminOAuthAdapter;
  handleResolver?: AdminHandleLookup;
  fetchImpl?: typeof fetch;
}

export function mountAdminFeature(options: MountAdminFeatureOptions) {
  const { app, config, adminStore, oauthAdapter, handleResolver, fetchImpl } =
    options;
  const auth = createAdminAuth({
    config,
    adminStore,
    ...(oauthAdapter ? { oauthAdapter } : {}),
    ...(handleResolver ? { handleResolver } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  const operations = createAdminOperations({
    ...options,
    resolveHandle: (raw) => auth.resolveHandle(raw),
  });
  mountAdminXrpcRoutes({
    app,
    operations,
    authenticateXrpc: (req) => auth.authenticateXrpc(req),
    assertCsrf: (req, principal) => auth.assertXrpcCsrf(req, principal),
  });
  mountAdminPages({
    app,
    auth,
    operations,
    inviteCodeRequired: config.inviteCodeRequired === true,
    ...(config.handleDomains ? { handleDomains: config.handleDomains } : {}),
  });
  return { auth, operations };
}
