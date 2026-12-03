// Child-process environment for fake-Docker launcher tests. The caller's
// Docker selectors (for example the CI workflow's default context) must not
// change what a test exercises, so each test names its context explicitly.
const AMBIENT_SELECTOR =
  /^(DOCKER_|COMPOSE_|ENTRYWAY_DOCKER_|ENTRYWAY_INCOMING_RESTART$)/;

export function hermeticDockerEnv(overrides = {}, context = "rootless") {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !AMBIENT_SELECTOR.test(name),
    ),
  );
  return { ...inherited, ENTRYWAY_DOCKER_CONTEXT: context, ...overrides };
}
