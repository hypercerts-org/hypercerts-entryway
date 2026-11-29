import { z } from "zod";
import { readProtectedJson } from "../protected-json.js";
import { createDeploymentControllerClient } from "./deployment-controller-client.js";
import {
  ControllerContractError,
  controllerDescribeRequestSchema,
} from "./deployment-controller-contract.js";

const { authorityId, callerId, controllerEpoch, deploymentId, hostId } =
  controllerDescribeRequestSchema.shape;
const credential = z.string().min(1).max(65_536);
const configurationSchema = z.strictObject({
  endpoint: z.string().max(2048),
  dialAddress: z.string().max(64),
  ca: credential,
  clientCertificate: credential,
  clientPrivateKey: credential,
  issuer: authorityId,
  authorityId,
  callerId,
  signingKeys: z.record(authorityId, credential),
  timeoutMs: z.number().int().min(100).max(10_000),
  hosts: z
    .array(z.strictObject({ hostId, deploymentId, controllerEpoch }))
    .min(1)
    .max(256),
});

export async function loadPdsQualificationController(
  path: string,
  issue: Parameters<typeof createDeploymentControllerClient>[1],
  consume: Parameters<typeof createDeploymentControllerClient>[2],
) {
  try {
    const settings = configurationSchema.parse(
      await readProtectedJson(path, 131_072),
    );
    const hosts = new Map(settings.hosts.map((host) => [host.hostId, host]));
    if (hosts.size !== settings.hosts.length) throw new Error();
    const client = createDeploymentControllerClient(
      {
        ...settings,
        allowedHosts: settings.hosts,
        ca: Buffer.from(settings.ca),
        clientCertificate: Buffer.from(settings.clientCertificate),
        clientPrivateKey: Buffer.from(settings.clientPrivateKey),
        signingKeys: new Map(Object.entries(settings.signingKeys)),
      },
      issue,
      consume,
    );
    return (candidate: {
      hostId: string;
      revision: number;
      serviceDid: string;
      publicEndpoint: string;
    }) => {
      const deployment = hosts.get(candidate.hostId);
      if (!deployment)
        throw new ControllerContractError("ControllerIdentityMismatch");
      return client.describe({ ...candidate, ...deployment });
    };
  } catch {
    throw new Error("InvalidPdsQualificationControllerConfiguration");
  }
}
