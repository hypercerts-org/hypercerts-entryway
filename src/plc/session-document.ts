import * as plc from "@did-plc/lib";

/**
 * The optional `didDoc` of a session answer, or undefined when the directory
 * cannot be read: a session does not depend on the directory. Never use it to
 * check a key, host or handle; those reads call `getDocument` and fail closed.
 */
export async function didDocForSession(
  client: Pick<plc.Client, "getDocument">,
  did: string,
): Promise<plc.DidDocument | undefined> {
  try {
    return await client.getDocument(did);
  } catch (error) {
    // The error can carry upstream text; its status is the only safe part.
    console.warn(
      JSON.stringify({
        event: "session.did-doc-omitted",
        status: error instanceof plc.PlcClientError ? error.status : 500,
      }),
    );
    return undefined;
  }
}
