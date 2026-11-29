import express from "express";
import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "node:net";
import { Writable } from "node:stream";

const startupReachedListen = new Error("StartupReachedListen");
let app;
// Capture main's assembled application before any listener or background worker starts.
Server.prototype.listen = () => {
  throw new Error("UnexpectedNetworkListener");
};
express.application.listen = function () {
  app = this;
  throw startupReachedListen;
};

async function request(method, url, authorization) {
  const transport = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const req = new IncomingMessage(transport);
  req.method = method;
  req.url = url;
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.complete = true;
  req.headers = {
    ...(authorization ? { authorization } : {}),
    ...(method === "POST"
      ? { "content-type": "application/json", "content-length": "2" }
      : {}),
  };
  if (method === "POST") req.push("{}");
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(transport);
  const finished = once(res, "finish", { signal: AbortSignal.timeout(2000) });
  app(req, res);
  await finished;
  return {
    status: res.statusCode,
    challenge: Boolean(res.getHeader("www-authenticate")),
  };
}

try {
  await import("../../dist/src/main.mjs");
  throw new Error("StartupDidNotReachListen");
} catch (error) {
  if (error === startupReachedListen) {
    const issuePath = "/admin/pds-registry/hosts/startup-host/qualification";
    const authorization =
      process.env.STARTUP_FIXTURE_OPERATOR &&
      `Basic ${Buffer.from(`qualification:${process.env.STARTUP_FIXTURE_OPERATOR}`).toString("base64")}`;
    console.log(
      JSON.stringify({
        form: await request("GET", issuePath),
        anonymousIssue: await request("POST", issuePath),
        operatorIssue: await request("POST", issuePath, authorization),
        consume: await request(
          "POST",
          "/admin/pds-registry/qualification/consume",
        ),
      }),
    );
  } else {
    const known = [
      "InvalidPdsQualificationControllerConfiguration",
      "InvalidPdsQualificationOperatorsConfiguration",
    ];
    console.log(
      JSON.stringify({
        startupError: known.includes(error?.message)
          ? error.message
          : "UnexpectedStartupError",
      }),
    );
    process.exitCode = 1;
  }
}
