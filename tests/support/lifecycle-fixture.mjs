import { loadLifecycleConfiguration } from "../../dist/src/http/lifecycle.js";

/** The lifecycle of an application under test. The probe opens a connection for
 * each request, and a request whose probe is late is refused with a 503. A
 * loaded machine needs the time that a deployment gets. */
export const testLifecycleConfiguration = {
  probeTimeoutMs: loadLifecycleConfiguration({}).probeTimeoutMs,
  shutdownTimeoutMs: 1000,
};
