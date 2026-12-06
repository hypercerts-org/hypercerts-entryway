// Test-only preload for an isolated managed-return recovery project.
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { createLazyManagedReturnFault } from "./managed-return-fault.mjs";

const path = process.env.MANAGED_RETURN_FAULT_CONFIG;
if (!path) throw new Error("ManagedReturnFaultConfigRequired");
const fault = createLazyManagedReturnFault({
  configPath: path,
  delegate: CustodyPlcClient.prototype.sendOperation,
});
CustodyPlcClient.prototype.sendOperation = fault.wrapper;
