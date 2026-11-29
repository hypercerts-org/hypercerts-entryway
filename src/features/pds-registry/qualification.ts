import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PdsQualificationStore } from "../../database/pds-qualification.port.js";
import {
  controllerQualificationWriteRequestSchema,
  controllerQualificationWriteScopeSchema,
  qualificationWriteGrantSchema,
  qualificationDeployment,
  type ControllerBinding,
} from "../../pds/deployment-controller-contract.js";

const hostSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

/** The operator grants a test write; only the controller that owns the route can verify a test. */
export function createPdsQualification(
  store: PdsQualificationStore,
  describe: (context: {
    hostId: string;
    revision: number;
    serviceDid: string;
    publicEndpoint: string;
  }) => Promise<ControllerBinding>,
) {
  return {
    async request(hostId: unknown, input: unknown) {
      const host = hostSchema.safeParse(hostId);
      const request =
        controllerQualificationWriteRequestSchema.safeParse(input);
      if (!host.success || !request.success)
        throw new Error("InvalidPdsQualificationRequest");
      const previous = await store.find(host.data, request.data);
      if (previous) return previous;
      const { manifestDigest, ...candidate } = await store.candidate(
        host.data,
        request.data.revision,
      );
      const binding = await describe({
        hostId: host.data,
        revision: request.data.revision,
        ...candidate,
      });
      if (binding.hostId !== host.data)
        throw new Error("PdsQualificationConflict");
      const scope = controllerQualificationWriteScopeSchema.parse({
        ...request.data,
        purpose: "staged-qualification",
        attemptId: randomUUID(),
        manifestDigest,
        deployment: qualificationDeployment(binding),
      });
      return store.issue(scope, binding);
    },
    async consume(input: unknown, authorization: unknown) {
      const scope = controllerQualificationWriteScopeSchema.safeParse(input);
      const grant = qualificationWriteGrantSchema.safeParse(authorization);
      if (!scope.success || !grant.success)
        throw new Error("PdsQualificationDenied");
      // Refuse unknown grants before calling the controller. The transaction rechecks after I/O.
      await store.check(scope.data, grant.data);
      const { hostId, revision, serviceDid, publicEndpoint } =
        scope.data.deployment;
      const binding = await describe({
        hostId,
        revision,
        serviceDid,
        publicEndpoint,
      });
      return store.consume(scope.data, grant.data, binding);
    },
  };
}
