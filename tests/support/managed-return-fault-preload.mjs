// Test-only preload for an isolated managed-return recovery project.
import { readFileSync } from "node:fs";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { createManagedReturnFault } from "./managed-return-fault.mjs";

const path = process.env.MANAGED_RETURN_FAULT_CONFIG;
if (!path) throw new Error("ManagedReturnFaultConfigRequired");
const config = JSON.parse(readFileSync(path, "utf8"));
const fault = createManagedReturnFault({
  ...config,
  delegate: CustodyPlcClient.prototype.sendOperation,
});
CustodyPlcClient.prototype.sendOperation = fault.wrapper;
