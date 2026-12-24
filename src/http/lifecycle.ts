import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { RequestHandler, Request, Response } from "express";
import { renderExperiencePage } from "../ui/experience.js";

export interface LifecycleConfiguration {
  probeTimeoutMs: number;
  shutdownTimeoutMs: number;
  /** How long a stopping process keeps serving after it reports draining. */
  withdrawalMs?: number;
}

export function loadLifecycleConfiguration(
  env: Record<string, string | undefined>,
): LifecycleConfiguration {
  const milliseconds = (
    name: string,
    fallback: number,
    maximum: number,
    minimum = 1,
  ) => {
    const raw = env[name];
    if (raw !== undefined && raw.trim() === "")
      throw new Error("InvalidLifecycleConfiguration");
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
      throw new Error("InvalidLifecycleConfiguration");
    return value;
  };
  const shutdownTimeoutMs = milliseconds("SHUTDOWN_TIMEOUT_MS", 15_000, 60_000);
  const withdrawalMs = milliseconds("SHUTDOWN_WITHDRAWAL_MS", 5_000, 30_000, 0);
  if (withdrawalMs >= shutdownTimeoutMs)
    throw new Error("InvalidLifecycleConfiguration");
  return {
    probeTimeoutMs: milliseconds("DATABASE_PROBE_TIMEOUT_MS", 2_000, 10_000),
    shutdownTimeoutMs,
    withdrawalMs,
  };
}

/** Local process lifecycle only. Durable ownership remains in the authority DB. */
export function createLifecycle({
  probe,
  configuration,
  instanceId = randomUUID(),
}: {
  probe: (timeoutMs: number) => Promise<boolean>;
  configuration: LifecycleConfiguration;
  instanceId?: string;
}) {
  let initialized = false;
  let draining = false;
  const drain = new AbortController();
  const startDraining = () => {
    draining = true;
    drain.abort();
  };
  // A stop has begun: report draining and end connections, but keep serving
  // until the ingress has withdrawn this process.
  let withdrawing = false;
  const leaving = () => withdrawing || draining;
  // This process's own configuration can no longer serve the shared state;
  // only a restart clears it.
  let unusable = false;
  let unusableReason: string | null = null;
  let activeRequests = 0;
  let notifyIdle: (() => void) | undefined;
  let shutdown: Promise<"complete" | "deadline"> | undefined;
  const workers = new Map<string, Promise<void>>();
  // Responses of admitted requests, so a stop can still mark those whose
  // headers are not yet sent.
  const admitted = new Set<Response>();
  // A draining process ends each connection with its response, so a proxy or
  // client that reuses connections cannot keep the process from stopping.
  const closeWhenDraining = (response: Response) => {
    if (leaving() && !response.headersSent) {
      response.setHeader("Connection", "close");
    }
  };
  const idle = () => activeRequests === 0 && workers.size === 0;
  const changed = () => {
    if (idle()) notifyIdle?.();
  };
  const ready = async (selectedProbe = probe) => {
    if (!initialized || draining || unusable) return false;
    const usable = await selectedProbe(configuration.probeTimeoutMs).catch(
      () => false,
    );
    return usable && initialized && !draining && !unusable;
  };
  const unavailable = (request: Request, response: Response) => {
    closeWhenDraining(response);
    response.setHeader("Retry-After", "2");
    response.setHeader("Cache-Control", "no-store");
    const path = request.path;
    const isOAuthProtocol =
      path.startsWith("/oauth/") ||
      path === "/.well-known/oauth-authorization-server";
    const isCorsProtocol =
      isOAuthProtocol ||
      path.startsWith("/xrpc/") ||
      path === "/.well-known/atproto-did";
    if (isCorsProtocol) {
      response.setHeader("Access-Control-Allow-Origin", "*");
      response.setHeader(
        "Access-Control-Expose-Headers",
        "DPoP-Nonce, WWW-Authenticate, Retry-After",
      );
    }
    if (request.get("accept")?.includes("text/html")) {
      const nonce = randomUUID();
      const rendered = renderExperiencePage({
        title: "Service temporarily unavailable",
        body: `<p role="alert">This request was not started.</p><p>Return to the previous page and review your details. Retry when service resumes. Details you have not submitted are not saved by this response.</p><button id="go-back" class="primary-action" type="button">Return to previous page</button><script nonce="${nonce}">document.getElementById("go-back").addEventListener("click",()=>{if(history.length>1)history.back();else location.assign("/")})</script>`,
        // A plain page in the standalone shell: it must render while the
        // service is unavailable, without depending on feature components.
        policy: { scriptNonce: nonce, layout: "standalone" },
      });
      response.setHeader(
        "Content-Security-Policy",
        rendered.contentSecurityPolicy,
      );
      response.setHeader("Referrer-Policy", "same-origin");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.status(503).type("html").send(rendered.html);
      return;
    }
    if (isOAuthProtocol) {
      const description =
        "This request was not started because the service is temporarily unavailable. Retry when service resumes.";
      response.status(503).json({
        error: "temporarily_unavailable",
        error_description: description,
        message: description,
      });
      return;
    }
    response.status(503).json({
      error: "ServiceUnavailable",
      message:
        "This request was not started because the service is temporarily unavailable. Retry when service resumes.",
    });
  };
  const readinessWithProbe =
    (selectedProbe: (timeoutMs: number) => Promise<boolean>): RequestHandler =>
    (_request, response, next) => {
      response.setHeader("x-entryway-instance", instanceId);
      void ready(selectedProbe)
        .then((usable) => {
          usable = usable && !leaving();
          closeWhenDraining(response);
          response.status(usable ? 200 : 503).json({
            status: usable ? "ready" : leaving() ? "draining" : "unavailable",
            instanceId,
          });
        })
        .catch(next);
    };
  const readiness = readinessWithProbe(probe);
  const admission: RequestHandler = (request, response, next) => {
    response.setHeader("x-entryway-instance", instanceId);
    void ready()
      .then((usable) => {
        // The asynchronous probe can outlive the incoming connection. This work
        // has not been admitted yet; normal completed request bodies still pass.
        if (request.aborted || response.destroyed) return;
        if (!usable || draining) return unavailable(request, response);
        activeRequests++;
        admitted.add(response);
        // An aborted connection is NOT proof its async authority work finished.
        // Without finish, drain reaches the explicit process deadline instead of
        // prematurely closing storage beneath a still-running request.
        let isCounted = true;
        const release = () => {
          if (!isCounted) return;
          isCounted = false;
          admitted.delete(response);
          activeRequests--;
          changed();
        };
        response.once("close", () => admitted.delete(response));
        response.once("finish", release);
        // A response that is cut off never finishes. Its handler calls this when
        // all of its work is over.
        response.locals.release = release;
        next();
      })
      .catch(next);
  };
  return {
    instanceId,
    readiness,
    readinessWithProbe,
    admission,
    ready,
    initialize() {
      initialized = true;
    },
    /** Whether this process is stopping or withdrawing: long work should end between steps. */
    isLeaving: leaving,
    beginDrain: startDraining,
    /** Aborted when requests stop being admitted. Work that only serves its
     * client, and can be cut off, ends then instead of at the deadline. */
    drainSignal: drain.signal,
    /** Take this process out of service until it is restarted. */
    markUnusable(reason = "keyring-unavailable") {
      unusable = true;
      unusableReason = reason;
    },
    status() {
      return {
        initialized,
        draining,
        withdrawing,
        leaving: leaving(),
        unusable,
        unusableReason,
        probeTimeoutMs: configuration.probeTimeoutMs,
      };
    },
    get draining() {
      return draining;
    },
    runWorker(name: string, work: () => Promise<unknown>): Promise<void> {
      if (leaving() || !initialized) return Promise.resolve();
      const existing = workers.get(name);
      if (existing) return existing;
      const task = Promise.resolve()
        .then(async () => {
          const usable = await ready();
          if (usable && !leaving()) await work();
        })
        .finally(() => {
          workers.delete(name);
          changed();
        });
      workers.set(name, task);
      return task;
    },
    stop(server: Server, closeStorage: () => Promise<void>) {
      if (shutdown) return shutdown;
      withdrawing = true;
      server.prependListener("request", (_request, response) =>
        response.setHeader("Connection", "close"),
      );
      for (const response of admitted) closeWhenDraining(response);
      shutdown = new Promise<"complete" | "deadline">((resolve, reject) => {
        let expired = false;
        const deadline = setTimeout(() => {
          expired = true;
          resolve("deadline");
        }, configuration.shutdownTimeoutMs);
        const close = () => {
          if (expired) return;
          startDraining();
          const closed = new Promise<void>((done, fail) => {
            server.close((error) => (error ? fail(error) : done()));
            server.closeIdleConnections();
          });
          const workDone = idle()
            ? Promise.resolve()
            : new Promise<void>((done) => {
                notifyIdle = done;
              });
          void Promise.all([closed, workDone])
            .then(async () => {
              if (expired) return;
              await closeStorage();
              if (expired) return;
              clearTimeout(deadline);
              resolve("complete");
            })
            .catch((error: unknown) => {
              clearTimeout(deadline);
              reject(error);
            });
        };
        const withdrawalMs = configuration.withdrawalMs ?? 0;
        // The ingress must see the failed readiness probe before the listener
        // closes; until then this process keeps serving.
        if (draining || withdrawalMs === 0) close();
        else setTimeout(close, withdrawalMs);
      });
      return shutdown;
    },
  };
}
export type Lifecycle = ReturnType<typeof createLifecycle>;
