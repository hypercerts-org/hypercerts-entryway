// Test-only preload support for a real Entryway process on a registry
// sandbox. Registry PDS calls use the pinned node:https transport
// (src/pds/registry-transport.mjs), not global fetch, so fault preloads hook
// node:https for one XRPC method. Never imported by production code.
import https from "node:https";

/**
 * Intercept registry transport requests whose path is `/xrpc/<method>`.
 * The request is sent only after `decide({ url, method, headers, body })` resolves:
 * - `{ hold: true }` never sends it (the process is about to be killed);
 * - `{ headers }` sends it with replaced headers;
 * - `{ onResponse(response, deliver, fail) }` receives the real response and
 *   either delivers it to the transport or fails the request with an error.
 * Any other value sends the request unchanged. Other requests are untouched.
 */
export function interceptRegistryXrpc(method, decide) {
  const nativeRequest = https.request;
  https.request = function (url, options, callback) {
    const target = url instanceof URL ? url : undefined;
    if (
      target?.pathname !== `/xrpc/${method}` ||
      typeof options?.lookup !== "function"
    )
      return nativeRequest.call(this, url, options, callback);
    const chunks = [];
    const listeners = [];
    const facade = {
      on(event, listener) {
        listeners.push([event, listener]);
        return facade;
      },
      write(chunk) {
        chunks.push(Buffer.from(chunk));
        return true;
      },
      end() {
        const body = Buffer.concat(chunks).toString("utf8");
        const fail = (error) => {
          for (const [event, listener] of listeners)
            if (event === "error") listener(error);
        };
        Promise.resolve(
          decide({
            url: target.href,
            method: options.method ?? "GET",
            headers: options.headers,
            body,
          }),
        )
          .then((decision) => {
            if (decision?.hold) return;
            const request = nativeRequest.call(
              https,
              url,
              { ...options, headers: decision?.headers ?? options.headers },
              (response) =>
                decision?.onResponse
                  ? decision.onResponse(response, callback, fail)
                  : callback(response),
            );
            for (const [event, listener] of listeners)
              request.on(event, listener);
            if (chunks.length) request.write(Buffer.concat(chunks));
            request.end();
          })
          .catch(fail);
        return facade;
      },
    };
    return facade;
  };
}
