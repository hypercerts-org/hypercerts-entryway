import { HandleResolver } from "@atproto/identity";

/** Replaces the network lookup of a handle's domain. `records` maps a handle to
 * the DID its domain names; `lookups` lists the handles asked for. */
export function stubDomainRecords() {
  const original = HandleResolver.prototype.resolve;
  const records = new Map();
  const lookups = [];
  HandleResolver.prototype.resolve = async (handle) => {
    lookups.push(handle);
    return records.get(handle);
  };
  return {
    records,
    lookups,
    restore() {
      HandleResolver.prototype.resolve = original;
    },
  };
}
