// Fake request and response objects fed straight to a recorder's handlers; no
// browser. A response body is readable only while its document is alive,
// evaluated when the read is CALLED, like the browser. Shared by the recorder
// and leg native tests; it is a test double and never runs in the container.
export function fakeExchanges() {
  const handlers = {};
  const bodies = [];
  const exchanges = {
    lateBodyReads: 0,
    connect(recorder) {
      handlers.request = [recorder.onRequest];
      handlers.response = [recorder.onResponse];
    },
    emitRequest(
      url,
      method = "GET",
      postData = "",
      headers = {},
      { navigation = false, subframe = false } = {},
    ) {
      const request = {
        url: () => url,
        method: () => method,
        postData: () => postData || null,
        isNavigationRequest: () => navigation,
        frame: () => ({ parentFrame: () => (subframe ? {} : null) }),
        headerValue: async (name) => headers[name.toLowerCase()] ?? null,
      };
      for (const handler of handlers.request ?? []) handler(request);
      return request;
    },
    emitResponse(
      request,
      {
        status = 200,
        body = "",
        headers = {},
        unreadable = false,
        pending = false,
      } = {},
    ) {
      const state = { navigatedAway: false };
      bodies.push(state);
      const readBody = () => {
        if (pending) return new Promise(() => {});
        if (state.navigatedAway) exchanges.lateBodyReads += 1;
        if (unreadable || state.navigatedAway)
          return Promise.reject(
            new Error("No resource with given identifier found"),
          );
        return Promise.resolve(body);
      };
      for (const handler of handlers.response ?? [])
        handler({
          url: () => request.url(),
          request: () => request,
          status: () => status,
          headerValue: async (name) => headers[name.toLowerCase()] ?? null,
          text: () => readBody(),
        });
    },
    // A cross-document main-frame navigation drops the bodies of every
    // response the previous document received. Headers stay.
    navigate() {
      for (const state of bodies) state.navigatedAway = true;
    },
  };
  return exchanges;
}
