import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * lines:    parsed rolling-restart-requests.jsonl
 * restarts: [{ node, replaced, replacement, stop, ready }] in order; `stop` and
 *           `ready` are epoch milliseconds recorded by the controller, the two
 *           instance IDs come from the browser run's report
 * initial:  the two instance IDs before the first restart
 * Returns the violated clauses, empty when the run is acceptable.
 */
export function rollingRestartVerdict({ lines, restarts, initial }) {
  const violated = [];
  const answered = lines.filter((line) => line.instance !== null);
  const known = new Set([
    ...initial,
    ...restarts.map(({ replacement }) => replacement),
  ]);
  const served = (id, from, to) =>
    lines.some(
      (line) => line.instance === id && line.t >= from && line.t <= to,
    );
  const first = restarts[0];
  const last = restarts.at(-1);

  if (lines.some((line) => line.status === 0 || line.status >= 500))
    violated.push("a request failed");
  if (lines.some((line) => line.status !== 0 && line.instance === null))
    violated.push("a response came from the ingress, not from a node");
  if (
    answered.some(
      (line) =>
        line.status < 500 &&
        line.status !== (line.method === "POST" ? 401 : 200),
    )
  )
    violated.push("an unexpected status");
  if (
    restarts.some(({ replaced, ready }) =>
      lines.some((line) => line.instance === replaced && line.t > ready),
    )
  )
    violated.push(
      "a replaced process answered after its replacement was ready",
    );
  if (answered.some((line) => !known.has(line.instance)))
    violated.push("an unknown process answered");
  if (
    restarts.length < 2 ||
    first === undefined ||
    !lines.some((line) => line.t < first.stop) ||
    restarts.some(
      ({ stop, ready }) =>
        !lines.some((line) => line.t >= stop && line.t <= ready),
    ) ||
    !lines.some((line) => line.t > last.ready)
  )
    violated.push("the loop did not span the restarts");
  const current = initial.map(
    (id) => restarts.find(({ replaced }) => replaced === id)?.replacement ?? id,
  );
  if (
    initial.some((id) => !served(id, -Infinity, (first?.stop ?? 0) - 1)) ||
    current.some((id) => !served(id, (last?.ready ?? 0) + 1, Infinity))
  )
    violated.push("a node never served");
  return violated;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = "/app/artifacts";
  const jsonl = async (name) =>
    (await readFile(`${dir}/${name}`, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const lines = await jsonl("rolling-restart-requests.jsonl");
  const triggers = new Map(
    (await jsonl("rolling-restart-triggers.jsonl")).map(({ name, t }) => [
      name,
      t,
    ]),
  );
  const report = JSON.parse(
    await readFile(`${dir}/rolling-restart-report.json`, "utf8"),
  );
  const restarts = report.restarts.map((restart, index) => {
    const label = ["first", "second"][index];
    return {
      ...restart,
      stop: triggers.get(`${label}-stop`),
      ready: triggers.get(`${label}-ready`),
    };
  });
  const violated = rollingRestartVerdict({
    lines,
    restarts,
    initial: report.initial,
  });
  if (violated.length) {
    for (const clause of violated) console.error(clause);
    process.exit(1);
  }
  console.log(
    `rolling-restart requests=${lines.length} restarts=${restarts.length} verdict=pass`,
  );
}
