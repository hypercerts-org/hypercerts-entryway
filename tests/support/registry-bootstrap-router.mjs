import { createServer, request } from "node:http";

// Sandbox-only router between two fixed bootstrap nodes. The node is chosen
// from a closed map, and only origin-relative request targets are forwarded.
const upstreams = new Map([
  ["bootstrap-a", "bootstrap-a"],
  ["bootstrap-b", "bootstrap-b"],
]);
const base = "https://router.invalid";
const hop = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function requestPath(url) {
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//"))
    return null;
  const parsed = new URL(url, base);
  return parsed.origin === base ? `${parsed.pathname}${parsed.search}` : null;
}

function forwardedHeaders(headers, omit) {
  const result = Object.create(null);
  for (const [name, value] of Object.entries(headers))
    if (!omit.has(name) && value !== undefined) result[name] = value;
  return result;
}

createServer((incoming, outgoing) => {
  const host = upstreams.get(
    String(incoming.headers["x-bootstrap-node"] ?? "bootstrap-a"),
  );
  const path = requestPath(incoming.url);
  if (!host || !path) return outgoing.writeHead(400).end();
  const upstream = request(
    {
      host,
      port: 3000,
      method: incoming.method,
      path,
      headers: forwardedHeaders(
        incoming.headers,
        new Set(["x-bootstrap-node"]),
      ),
    },
    (response) => {
      outgoing.writeHead(
        response.statusCode ?? 502,
        forwardedHeaders(response.headers, hop),
      );
      response.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.writeHead(502).end());
  incoming.pipe(upstream);
}).listen(3000, "0.0.0.0");
