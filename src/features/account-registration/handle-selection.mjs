import {
  generateRandomHandleLocalPart,
  isHandleMode,
  resolveHandleMode,
} from "../../accounts/handle-mode.js";
import { HttpError } from "../../http/http-error.mjs";

const GENERATION_ATTEMPTS = 5;

export const HANDLE_GENERATION_FAILED_MESSAGE =
  "Could not find a free handle. Try again.";

/** Generating a handle failed only because no free one turned up: the one
 * failure a user can retry. Anything else is not for a page to explain. */
export const isHandleGenerationFailure = (error) =>
  error?.error === "HandleGenerationFailed";

/** The hosted domain new handles are created under, without a leading dot.
 * Sandbox deployments that list fixed public handles host no domain. */
export async function hostedHandleDomain({ config, accounts }) {
  return config.publicHandles
    ? undefined
    : (await accounts.handleDomains())[0]?.replace(/^\./, "");
}

/** The domain a submitted form or availability check names (the one its page
 * displayed), so reordering domains after that page rendered cannot change the
 * handle. Null when the named domain is no longer hosted; nothing may be created
 * under it. Without a named domain the current first domain applies. */
export async function submittedHandleDomain({ submitted, config, accounts }) {
  if (submitted === undefined || submitted === "")
    return await hostedHandleDomain({ config, accounts });
  if (typeof submitted !== "string" || config.publicHandles) return null;
  const hosted = (await accounts.handleDomains()).map((domain) =>
    domain.replace(/^\./, ""),
  );
  return hosted.includes(submitted) ? submitted : null;
}

/** The handle the application asked for with a handle login_hint (not a DID). */
export function hintedHandle(flow) {
  const requestedHint = flow.accountHint ?? flow.parameters?.login_hint;
  return typeof requestedHint === "string" && !requestedHint.startsWith("did:")
    ? requestedHint.toLowerCase()
    : null;
}

/** The mode this signup offers. A flow stores the mode its authorization
 * resolved; a standalone flow, or one stored before modes existed, follows the
 * live Admin default. A signup that cannot offer a choice of handle (fixed
 * public handles, or a handle the application asked for) is always a picker. */
export async function effectiveHandleMode({
  flow,
  config,
  accounts,
  defaultHandleMode,
}) {
  if (!(await hostedHandleDomain({ config, accounts })) || hintedHandle(flow))
    return "picker";
  return isHandleMode(flow.handleMode)
    ? flow.handleMode
    : resolveHandleMode({ configDefault: await defaultHandleMode?.() });
}

/** A random hosted handle that is valid and not taken or reserved right now.
 * Returns the bare label and the full handle. A handle another request claims
 * before the account is created is still caught by creation itself. */
export async function generateAvailableHandle({ accounts, config }) {
  const domain = await hostedHandleDomain({ config, accounts });
  if (!domain)
    throw new HttpError(
      409,
      "HandleGenerationUnavailable",
      "This service does not assign hosted handles",
    );
  for (let attempt = 0; attempt < GENERATION_ATTEMPTS; attempt += 1) {
    const label = generateRandomHandleLocalPart(domain);
    const handle = `${label}.${domain}`;
    try {
      await accounts.validateHandle(handle);
      return { label, handle };
    } catch (error) {
      if (error?.error !== "HandleNotAvailable") throw error;
    }
  }
  throw new HttpError(
    503,
    "HandleGenerationFailed",
    HANDLE_GENERATION_FAILED_MESSAGE,
  );
}

/** The handle a `random`-mode flow is bound to. The first call generates one
 * and stores it on the flow, so every later render and the creation itself use
 * the same handle; the user never types one. `replacing` names a stored handle
 * that turned out to be taken: it is replaced, unless another request already
 * did. `flow.assignedHandle` is updated for the caller. */
export async function assignHandle({
  db,
  flows,
  accounts,
  config,
  flow,
  browser,
  replacing,
}) {
  if (flow.assignedHandle && flow.assignedHandle !== replacing)
    return flow.assignedHandle;
  const { handle } = await generateAvailableHandle({ accounts, config });
  flow.assignedHandle = await db.transact(async () => {
    const current = await flows.readFlow(flow.id, browser);
    if (current.assignedHandle && current.assignedHandle !== replacing)
      return current.assignedHandle;
    current.assignedHandle = handle;
    await flows.save(current);
    return handle;
  });
  return flow.assignedHandle;
}
