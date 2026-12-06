// Loaded only by the owned managed-winner process, separately from fault injection.
import { managedCreateBarrierDecision } from "./managed-create-barrier.mjs";
import { interceptRegistryXrpc } from "./registry-request-hook.mjs";

const directory = process.env.MANAGED_CREATE_BARRIER_DIRECTORY;
const origin = process.env.MANAGED_CREATE_BARRIER_ORIGIN;
if (!directory || !origin)
  throw new Error("Managed create barrier requires directory and origin");
interceptRegistryXrpc(
  "com.atproto.server.createAccount",
  managedCreateBarrierDecision({ origin, directory }),
);
