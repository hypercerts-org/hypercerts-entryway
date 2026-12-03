// Test-only, fail-closed inspection of an owned managed-return Compose model.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

const [context, project, sandbox, root, variant] = process.argv.slice(2);
function docker(...args) {
  const result = spawnSync("docker", ["--context", context, ...args], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) throw Error();
  return result.stdout;
}
try {
  if (context !== "rootless" || !["base", "overlay"].includes(variant))
    throw Error();
  const files = [
    "-f",
    `${sandbox}/compose.yaml`,
    "-f",
    `${root}/tests/atmosphere/stacks/${variant === "overlay" ? "managed-return-restart.yaml" : "incoming-source-mail.yaml"}`,
  ];
  const model = JSON.parse(
    docker(
      "compose",
      "--project-name",
      project,
      ...files,
      "--profile",
      "*",
      "config",
      "--format",
      "json",
    ),
  );
  if (model.name !== project) throw Error();
  const planned = { volume: new Map(), network: new Map() };
  for (const [kind, section] of [
    ["volume", "volumes"],
    ["network", "networks"],
  ]) {
    for (const [key, value] of Object.entries(model[section] ?? {})) {
      if (
        !value ||
        value.external ||
        typeof value.name !== "string" ||
        !value.name.startsWith(`${project}_`) ||
        planned[kind].has(value.name)
      )
        throw Error();
      planned[kind].set(value.name, key);
    }
  }
  const roots = [
    sandbox,
    `${root}/tests/support`,
    `${root}/tests/atmosphere`,
    `${root}/tests/artifacts/${project}`,
  ].map((path) => resolve(path));
  const beneath = (path, base) => {
    const part = relative(base, path);
    return part === "" || (!part.startsWith("..") && !isAbsolute(part));
  };
  for (const [serviceName, service] of Object.entries(model.services ?? {})) {
    if (
      service.container_name &&
      !service.container_name.startsWith(`${project}-`) &&
      !service.container_name.startsWith(`${project}_`)
    )
      throw Error();
    if (!serviceName || !service) throw Error();
    for (const mount of service.volumes ?? []) {
      if (mount.type === "volume") {
        if (
          ![...planned.volume.keys(), ...planned.volume.values()].includes(
            mount.source,
          )
        )
          throw Error();
      } else if (mount.type === "bind") {
        const source = resolve(mount.source);
        if (
          !isAbsolute(mount.source) ||
          !roots.some((base) => beneath(source, base))
        )
          throw Error();
        if (existsSync(source) && realpathSync(source) !== source)
          throw Error();
      } else if (mount.type !== "tmpfs") throw Error();
    }
  }
  for (const kind of ["volume", "network", "container"]) {
    const names = docker(
      kind,
      "ls",
      ...(kind === "container" ? ["--all"] : []),
      "--format",
      kind === "container" ? "{{.Names}}" : "{{.Name}}",
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    for (const name of names) {
      const relevant =
        kind === "container"
          ? name.startsWith(`${project}-`) || name.startsWith(`${project}_`)
          : planned[kind].has(name);
      if (!relevant) continue;
      const inspected = JSON.parse(docker(kind, "inspect", name));
      if (!Array.isArray(inspected) || inspected.length !== 1) throw Error();
      const labels =
        kind === "container"
          ? inspected[0].Config?.Labels
          : inspected[0].Labels;
      if (labels?.["com.docker.compose.project"] !== project) throw Error();
      if (kind === "container") {
        if (
          !Object.hasOwn(
            model.services ?? {},
            labels?.["com.docker.compose.service"],
          )
        )
          throw Error();
      } else if (
        labels?.[`com.docker.compose.${kind}`] !== planned[kind].get(name)
      )
        throw Error();
    }
  }
  for (const kind of ["container", "volume", "network"]) {
    const names = docker(
      kind,
      "ls",
      ...(kind === "container" ? ["--all"] : []),
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--format",
      kind === "container" ? "{{.Names}}" : "{{.Name}}",
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    for (const name of names)
      if (
        kind === "container"
          ? !(name.startsWith(`${project}-`) || name.startsWith(`${project}_`))
          : !planned[kind].has(name)
      )
        throw Error();
  }
} catch {
  console.error("Managed return Compose ownership validation failed");
  process.exit(1);
}
