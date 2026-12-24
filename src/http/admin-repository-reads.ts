import { isValidCid } from "@atproto/common";
import {
  isSpaceRefString,
  isValidDid,
  isValidNsid,
  isValidRecordKey,
  isValidTid,
} from "@atproto/syntax";
import type { Express, Request, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import type { AdminActor } from "../accounts/admin-audit.js";
import { isHosted } from "../accounts/rules.js";
import type { AccountRow } from "../accounts/types.js";
import { adminActionEvent } from "../logging/admin-action-event.js";
import type { PlacedPds } from "../pds/pinned-admin-read.js";
import type { ForwardRepositoryRead } from "../pds/repository-reader.js";
import type { GatewayMethod } from "./admin-gateway-commands.js";
import { HttpError } from "./http-error.mjs";

interface Parameter {
  isValid(value: string): boolean | Promise<boolean>;
  isOptional?: true;
  isList?: true;
}

interface RepositoryRead {
  /** The parameter that names the account. */
  account: "did" | "repo";
  parameters: Record<string, Parameter>;
  /** The error names that the lexicon declares. */
  errors: readonly string[];
}

const did = { isValid: isValidDid };
const cid = { isValid: isValidCid };
const collection = { isValid: isValidNsid };
const rkey = { isValid: isValidRecordKey };
const space = { isValid: isSpaceRefString };
const since = { isValid: isValidTid, isOptional: true } as const;
const cursor = { isValid: () => true, isOptional: true } as const;
const limit = {
  isValid: (value: string) =>
    /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 1000,
  isOptional: true,
} as const;
const flag = {
  isValid: (value: string) => value === "true" || value === "false",
  isOptional: true,
} as const;

const UNAVAILABLE = [
  "RepoNotFound",
  "RepoTakendown",
  "RepoSuspended",
  "RepoDeactivated",
];
const SPACE_UNAVAILABLE = ["SpaceNotFound", ...UNAVAILABLE];

/** Every read that the stock PDS opens to its admin password outside
 * `com.atproto.admin`, with the parameters and errors of its lexicon. No other
 * method is forwarded. */
export const REPOSITORY_READS = {
  "com.atproto.sync.getRepo": {
    account: "did",
    parameters: { did, since },
    errors: UNAVAILABLE,
  },
  "com.atproto.sync.getBlob": {
    account: "did",
    parameters: { did, cid },
    errors: ["BlobNotFound", ...UNAVAILABLE],
  },
  "com.atproto.sync.getBlocks": {
    account: "did",
    parameters: { did, cids: { ...cid, isList: true } },
    errors: ["BlockNotFound", ...UNAVAILABLE],
  },
  "com.atproto.sync.getLatestCommit": {
    account: "did",
    parameters: { did },
    errors: UNAVAILABLE,
  },
  "com.atproto.sync.getRecord": {
    account: "did",
    parameters: { did, collection, rkey },
    errors: ["RecordNotFound", ...UNAVAILABLE],
  },
  "com.atproto.sync.listBlobs": {
    account: "did",
    parameters: { did, since, limit, cursor },
    errors: UNAVAILABLE,
  },
  "com.atproto.sync.getCheckout": {
    account: "did",
    parameters: { did },
    errors: [],
  },
  "com.atproto.sync.getHead": {
    account: "did",
    parameters: { did },
    errors: ["HeadNotFound"],
  },
  "com.atproto.space.getRepo": {
    account: "repo",
    parameters: { space, repo: did },
    errors: ["InvalidSpaceMac", ...SPACE_UNAVAILABLE],
  },
  "com.atproto.space.getBlob": {
    account: "repo",
    parameters: { space, repo: did, cid },
    errors: ["BlobNotFound", ...SPACE_UNAVAILABLE],
  },
  "com.atproto.space.getLatestCommit": {
    account: "repo",
    parameters: { space, repo: did },
    errors: ["InvalidSpaceMac", ...SPACE_UNAVAILABLE],
  },
  "com.atproto.space.getRecord": {
    account: "repo",
    parameters: { space, repo: did, collection, rkey },
    errors: ["InvalidSpaceMac", "RecordNotFound", ...SPACE_UNAVAILABLE],
  },
  "com.atproto.space.listBlobs": {
    account: "repo",
    parameters: { space, repo: did, limit, cursor },
    errors: SPACE_UNAVAILABLE,
  },
  "com.atproto.space.listRecords": {
    account: "repo",
    parameters: {
      space,
      repo: did,
      collection: { ...collection, isOptional: true },
      limit,
      cursor,
      excludeValues: flag,
    },
    errors: ["InvalidCursor", ...SPACE_UNAVAILABLE],
  },
  "com.atproto.space.listRepoOps": {
    account: "repo",
    parameters: { space, repo: did, since, limit, cursor, excludeValues: flag },
    errors: ["InvalidCursor", "InvalidSpaceMac", ...SPACE_UNAVAILABLE],
  },
} as const satisfies Partial<Record<GatewayMethod, RepositoryRead>>;

/** How many reads one process keeps open to one PDS. A read can stay open for
 * minutes, so counting how many begin does not bound them. */
const MAX_OPEN_READS = 10;

/** The answer is chosen by whoever runs the PDS and leaves from Entryway's
 * origin, where no browser may show it or run it. */
const UNTRUSTED_CONTENT = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Content-Disposition": "attachment",
  "Cache-Control": "private, no-store",
};

/** The query for the PDS, built anew from the declared parameters. As the stock
 * server reads them: an empty value counts as none, only a list can be repeated,
 * and an undeclared parameter has no effect. */
async function declaredQuery(
  parameters: Record<string, Parameter>,
  given: URLSearchParams,
): Promise<URLSearchParams> {
  const query = new URLSearchParams();
  for (const [name, parameter] of Object.entries(parameters)) {
    const values = given.getAll(name).filter((value) => value !== "");
    const isCountRight =
      values.length === 1 ||
      Boolean(values.length ? parameter.isList : parameter.isOptional);
    const areValid = await Promise.all(
      values.map((value) => parameter.isValid(value)),
    );
    if (!isCountRight || areValid.includes(false))
      throw new HttpError(
        400,
        "InvalidRequest",
        `The parameter ${name} is missing, repeated or not valid`,
      );
    for (const value of values) query.append(name, value);
  }
  return query;
}

/** Whom `adminCaller` found: the shared password, or a key for one PDS. */
interface AdminCaller {
  /** Absent for the password. */
  keyId?: string;
  actorFor(did: string): { admin: AdminActor };
  assertHost(hostId: string | undefined): void;
}

/** Forwards the repository reads of an administrator to the PDS of the account,
 * with the admin password of the PDS that Entryway keeps. */
export function mountAdminRepositoryReads({
  app,
  accounts,
  adminCaller,
  adminKeyAccess,
  forwardRepositoryRead,
}: {
  app: Express;
  accounts: {
    get(did: string): Promise<AccountRow | null>;
    pdsFor(row: AccountRow): Promise<PlacedPds>;
  };
  adminCaller(req: Request, nsid: string): Promise<AdminCaller>;
  adminKeyAccess: { limit: RequestHandler };
  forwardRepositoryRead: ForwardRepositoryRead;
}): void {
  const callers = new WeakMap<Request, AdminCaller>();
  const openReads = new Map<string, number>();
  const whileOpen = async <T>(
    hostId: string,
    read: () => Promise<T>,
  ): Promise<T> => {
    const open = openReads.get(hostId) ?? 0;
    if (open >= MAX_OPEN_READS)
      throw new HttpError(
        429,
        "RateLimitExceeded",
        "Too many repository reads of this PDS are open; try again when one has ended",
      );
    openReads.set(hostId, open + 1);
    try {
      return await read();
    } finally {
      const left = openReads.get(hostId)! - 1;
      if (left) openReads.set(hostId, left);
      else openReads.delete(hostId);
    }
  };
  const readLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) =>
      callers.get(req)?.keyId ?? ipKeyGenerator(req.ip ?? ""),
    handler: (_req, _res, next) => {
      next(
        new HttpError(
          429,
          "RateLimitExceeded",
          "Too many repository reads; try again later",
        ),
      );
    },
  });

  for (const [nsid, read] of Object.entries<RepositoryRead>(REPOSITORY_READS)) {
    const authenticate: RequestHandler = async (req, _res, next) => {
      try {
        callers.set(req, await adminCaller(req, nsid));
        next();
      } catch (error) {
        next(error);
      }
    };
    app.get(
      `/xrpc/${nsid}`,
      adminKeyAccess.limit,
      authenticate,
      readLimit,
      async (req, res, next) => {
        try {
          const caller = callers.get(req)!;
          const query = await declaredQuery(
            read.parameters,
            new URL(req.originalUrl, "http://localhost").searchParams,
          );
          const account = query.get(read.account)!;
          const row = await accounts.get(account);
          caller.assertHost(row?.pdsId);
          if (!row || !isHosted(row))
            throw new HttpError(400, "RepoNotFound", "Repository not found");
          const pds = await accounts.pdsFor(row);
          const { admin } = caller.actorFor(account);
          let outcome = "RequestFailed";
          try {
            res.set(UNTRUSTED_CONTENT);
            outcome = await whileOpen(pds.id, () =>
              forwardRepositoryRead(
                pds,
                {
                  nsid,
                  query,
                  errors: read.errors,
                  isHead: req.method === "HEAD",
                },
                res,
              ),
            );
          } catch (error) {
            outcome = (error as { error?: string }).error ?? outcome;
            throw error;
          } finally {
            // Names no account: only who read, what kind and from which PDS.
            console.info(
              JSON.stringify({
                ...adminActionEvent({
                  action: nsid,
                  actorDid: admin.did,
                  actorRole: admin.role,
                  ...(admin.keyId === undefined ? {} : { keyId: admin.keyId }),
                  operationId: String(res.locals.operationId),
                  outcome,
                }),
                event: "admin.read_proxy",
                hostId: pds.id,
              }),
            );
          }
        } catch (error) {
          next(error);
        } finally {
          if (res.destroyed)
            (res.locals.release as (() => void) | undefined)?.();
        }
      },
    );
  }
}
