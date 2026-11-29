import type {
  ControllerBinding,
  ControllerQualificationWriteRequest,
  ControllerQualificationWriteScope,
} from "../pds/deployment-controller-contract.js";

export interface PdsQualificationAttempt {
  scope: ControllerQualificationWriteScope;
  expiresAt: number;
  state: "issued" | "expired" | "possibly-dispatched";
}
export interface PdsQualificationStore {
  find(
    hostId: string,
    request: ControllerQualificationWriteRequest,
  ): Promise<PdsQualificationAttempt | undefined>;
  candidate(
    hostId: string,
    revision: number,
  ): Promise<{
    serviceDid: string;
    publicEndpoint: string;
    manifestDigest: string;
  }>;
  issue(
    scope: ControllerQualificationWriteScope,
    binding: ControllerBinding,
  ): Promise<PdsQualificationAttempt & { grant?: string }>;
  check(scope: ControllerQualificationWriteScope, grant: string): Promise<void>;
  consume(
    scope: ControllerQualificationWriteScope,
    grant: string,
    binding: ControllerBinding,
  ): Promise<PdsQualificationAttempt>;
}
