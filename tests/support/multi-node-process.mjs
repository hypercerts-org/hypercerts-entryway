import { fork } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";

/** Starts one `multi-node-worker.mjs` process per node on the same database
 * configuration and checks they are independent: distinct operating-system
 * processes on distinct database backends. `registry` is the fixture context
 * from `registryWorkerContext`, or omitted for mail alone.
 *
 * Every event a worker reports is appended to `events` with the worker's
 * index as `node`. An event the worker waits on (a move starting or ending) is
 * also passed to the handler set with `onAsk(handler)`, which receives the
 * event and the function that answers it; by default it is answered at once.
 * `each(command)` runs the command in every worker together. Every process is
 * closed, or killed, after the test, whatever its outcome. */
export async function nodeProcesses(t, configuration, registry, count = 3) {
  const events = [];
  let onAsk = (event, answer) => answer();
  const nodes = await Promise.all(
    Array.from({ length: count }, (_, node) =>
      nodeProcess(t, { configuration, registry }, (event, answer) => {
        events.push({ ...event, node });
        if (answer) onAsk({ ...event, node }, answer);
      }),
    ),
  );
  const distinct = (key) => new Set(nodes.map((node) => node.identity[key]));
  assert.equal(distinct("processId").size, count, "one process per node");
  assert.equal(distinct("backendId").size, count, "one backend per node");
  return {
    nodes,
    events,
    onAsk(handler) {
      onAsk = handler;
    },
    each: (command) => Promise.all(nodes.map((node) => node.command(command))),
  };
}

async function nodeProcess(t, openArgs, report) {
  const child = fork(new URL("./multi-node-worker.mjs", import.meta.url), [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let next = 0;
  let output = "";
  const requests = new Map();
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  child.on("message", (message) => {
    if (message.event) {
      const { answer, ...event } = message;
      return report(
        event,
        answer === undefined ? undefined : () => child.send({ answer }),
      );
    }
    const request = requests.get(message.id);
    if (!request) return;
    requests.delete(message.id);
    clearTimeout(request.timer);
    if (message.ok) request.resolve(message.result);
    else
      request.reject(
        Object.assign(Error(`Worker command rejected: ${message.code}`), {
          code: message.code,
        }),
      );
  });
  child.on("exit", (code) => {
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(Error(`Worker exited ${code}`));
    }
    requests.clear();
  });
  const command = (name, args, { timeoutMs = 60_000 } = {}) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(Error(`Worker command timed out: ${name}`));
        child.kill("SIGKILL");
      }, timeoutMs);
      requests.set(id, { resolve, reject, timer });
      child.send({ id, command: name, args });
    });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    // A failed assertion may leave a move waiting on its answer: such a
    // worker is killed rather than closed, and a close that hangs is bounded.
    const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try {
      if (requests.size > 0) child.kill("SIGKILL");
      else {
        await command("close", undefined, { timeoutMs: 4_000 }).catch(() => {});
        if (child.connected) child.disconnect();
      }
      await exited;
    } finally {
      clearTimeout(kill);
    }
    assert.equal(output, "", "a worker must not print database state");
  });
  const identity = await command("open", openArgs);
  return { identity, command };
}
