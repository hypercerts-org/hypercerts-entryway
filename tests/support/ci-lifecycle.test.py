"""Contributors: verify owned cleanup and Docker selection without a daemon."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest


# The word after `tests/local.sh`, with optional quotes. A target given as a
# variable or expression cannot be checked statically, so it fails the check.
LOCAL_TARGET = re.compile(r"tests/local\.sh[\"']? +[\"']?([^\s\"']+)")
# Jobs that must be live jobs (they run `tests/local.sh up`); the check derives
# the live jobs from the workflow and requires at least these.
EXPECTED_LIVE_JOBS = {
    "browser-account",
    "browser-oauth",
    "migration",
    "faults",
    "process-crash",
    "registry",
    "registry-skew",
    "rolling-restart",
    "incoming-journey",
    "incoming-failures",
    "public-return",
    "profiles",
    "spaces",
}


def block(text, start, end):
    """Return the text after the first `start` and before the next `end`."""
    if start not in text:
        raise AssertionError(f"missing {start!r}")
    return text.split(start, 1)[1].split(end, 1)[0]


def increasing(text, markers):
    positions = [text.find(marker) for marker in markers]
    if -1 in positions or positions != sorted(set(positions)):
        raise AssertionError(f"markers not strictly ordered: {markers}")


def check_enrollment_ordering(local, workflow, profile_runner):
    """Raise AssertionError unless every sandbox enrolls before any step."""
    up = block(local, "\n  up)\n", "\n    ;;\n")
    last = [line for line in up.splitlines() if line.strip()][-1].strip()
    if last != '"$root/tests/local.sh" registry-enroll':
        raise AssertionError("up must end with registry-enroll")
    if up.count("registry-enroll") != 1 or up.find("compose build") > up.find("registry-enroll"):
        raise AssertionError("registry-enroll must follow the build, once")
    group = block(local, "\n  fresh-group)\n", "\n    ;;\n")
    prepare, enter, step = ('"$run_root/tests/local.sh" prepare', '"$run_root/tests/local.sh" up', 'echo "== $step"')
    if group.count(prepare) != 1 or group.count(enter) < 1:
        raise AssertionError("fresh-group must prepare once and enter before steps")
    increasing(group, [prepare, enter, step])
    slices = dict(re.findall(r"\n  ([a-z][a-z-]*):\n(.*?)(?=\n  [a-z][a-z-]*:\n|\Z)", workflow, re.S))
    live = {job for job, steps in slices.items() if "tests/local.sh up" in steps}
    if not EXPECTED_LIVE_JOBS <= live:
        raise AssertionError(f"jobs that do not run up: {sorted(EXPECTED_LIVE_JOBS - live)}")
    for job in sorted(live):
        steps = slices[job]
        if steps.count("tests/local.sh prepare") != 1 or steps.count("tests/local.sh up") != 1:
            raise AssertionError(f"{job} must prepare and enter once")
        increasing(steps, ["tests/local.sh prepare", "tests/local.sh up"])
        entered = steps.index("tests/local.sh up")
        for target in LOCAL_TARGET.finditer(steps):
            if target.group(1).startswith(("$", "`", "(")):
                raise AssertionError(f"{job} names a target the check cannot read")
            if target.group(1) not in ("prepare", "up") and target.start() < entered:
                raise AssertionError(f"{job} runs a target before up")
    profiles = block(workflow, "\n  profiles:\n", "\n  profiles-assert:\n")
    if "bash tests/support/run-resilience-profile.sh" not in profiles:
        raise AssertionError("profiles must delegate to the profile runner")
    runs = ['  run prepare "$root/tests/local.sh" prepare\n', '  run up "$root/tests/local.sh" up\n',
            "  run exercise "]
    if any(profile_runner.count(run) != 1 for run in runs):
        raise AssertionError("profile runner must prepare, enter and exercise once")
    increasing(profile_runner, runs)
    state = block(local, "\n  registry-bootstrap|registry-operator|registry-stock-check)\n", "\n    ;;\n")
    if "require_state" not in state:
        raise AssertionError("registry bootstrap must require an entered sandbox")


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        for directory in ["scripts", "tests/support", "tests/.runtime/parent", "bin"]:
            (self.root / directory).mkdir(parents=True)
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "scripts/ci-ownership.py", self.root / "scripts/ci-ownership.py")
        shutil.copy(source / "tests/support/rootless-docker.sh", self.root / "tests/support/rootless-docker.sh")
        docker = self.root / "bin/docker"
        docker.write_text('''#!/bin/bash
printf '%s | profiles=%s\\n' "$*" "${COMPOSE_PROFILES:-}" >> "$CALLS"
case "$*" in
  *' context inspect '*) echo "${ENDPOINT:-unix:///run/user/1000/docker.sock}" ;;
  *' info '*) echo "${SECURITY:-[\"name=rootless\"]}" ;;
  *' compose '*) exit "${CLEANUP_EXIT:-0}" ;;
  *) if [[ -n "${LEAK_RESOURCE:-}" && "$*" == *" $LEAK_RESOURCE ls "* ]]; then echo leaked; fi; exit "${INSPECT_EXIT:-0}" ;;
esac
''')
        docker.chmod(0o755)
        self.manifest = self.root / "reports/ownership.json"
        self.calls = self.root / "calls"
        ambient = {k: v for k, v in os.environ.items() if not re.match(r"(DOCKER_|COMPOSE_|ENTRYWAY_DOCKER_)", k)}
        self.env = {**ambient, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                    "ENTRYWAY_DOCKER_CONTEXT": "rootless", "CALLS": str(self.calls)}
        self.checkout = self.root / "tests/.runtime/parent"
        self.assertEqual(self.ownership("init").returncode, 0)
        self.assertEqual(self.ownership("register", str(self.checkout), "hypercerts-entryway-parent").returncode, 0)
        (self.checkout / "compose.yaml").write_text("services: {}")

    def ownership(self, action, *arguments, **environment):
        return subprocess.run(["python3", str(self.root / "scripts/ci-ownership.py"), action,
                               str(self.manifest), *arguments], env={**self.env, **environment},
                              capture_output=True, text=True, timeout=15)

    def guard(self, **environment):
        return subprocess.run(["bash", "-c", 'source "$1" && test -z "${DOCKER_HOST:-}"',
                               "guard", str(self.root / "tests/support/rootless-docker.sh")],
                              env={**self.env, **environment}, capture_output=True, timeout=15)

    def test_database_domain_inventory(self):
        source = Path(__file__).resolve().parents[2]
        for suite in [
            "tests/support/database-domains.test.mjs",
            "tests/support/ci-changes.test.mjs",
            "tests/support/sandbox-snapshot.test.mjs",
        ]:
            subprocess.run(["node", "--test", suite], cwd=source, check=True, timeout=30)

    def test_ci_workflow_gates_parallelism_and_ownership_cleanup(self):
        source = Path(__file__).resolve().parents[2]
        workflow = (source / ".github/workflows/ci.yml").read_text()
        self.assertNotIn("denoland/setup-deno", workflow)
        self.assertNotIn("package-network-diagnostics", workflow)
        self.assertIn("node scripts/ci-changes.mjs", workflow)
        self.assertIn("bash tests/atmosphere/aiab-bin.sh", workflow)
        registry = workflow.split("\n  registry:\n", 1)[1].split("\n  incoming-journey:\n", 1)[0]
        steps = ["ci-ownership.py register",
                 "run: bash tests/local.sh prepare", "run: bash tests/local.sh up",
                 "run: bash tests/local.sh registry-placement",
                 "run: bash tests/local.sh registry-mode-change",
                 "run: bash tests/local.sh registry-rotation", "if: always()",
                 "ci-ownership.py cleanup"]
        positions = [registry.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("timeout-minutes: 40", registry)
        incoming_j = workflow.split("\n  incoming-journey:\n", 1)[1].split("\n  incoming-failures:\n", 1)[0]
        for step in ["ci-ownership.py register", "run: bash tests/local.sh prepare",
                     "run: bash tests/local.sh up", "run: bash tests/local.sh incoming-public-journey",
                     "ci-ownership.py cleanup"]:
            self.assertIn(step, incoming_j)
        incoming_f = workflow.split("\n  incoming-failures:\n", 1)[1].split("\n  public-return:\n", 1)[0]
        for step in ["ci-ownership.py register", "run: bash tests/local.sh prepare",
                     "run: bash tests/local.sh up", "run: bash tests/local.sh incoming-public-failures",
                     "ci-ownership.py cleanup"]:
            self.assertIn(step, incoming_f)
        public_ret = workflow.split("\n  public-return:\n", 1)[1].split("\n  profiles:\n", 1)[0]
        for step in ["ENTRYWAY_LATE_CUTOVER: \"1\"", "ci-ownership.py register",
                     "run: bash tests/local.sh prepare", "run: bash tests/local.sh up",
                     "run: bash tests/local.sh _public-return-roundtrip-run",
                     "ci-ownership.py cleanup"]:
            self.assertIn(step, public_ret)
        skew = block(workflow, "\n  registry-skew:\n", "\n  rolling-restart:\n")
        steps = ["ci-ownership.py register",
                 "run: bash tests/local.sh prepare", "run: bash tests/local.sh up",
                 "run: bash tests/local.sh registry-skew", "if: always()",
                 "ci-ownership.py cleanup"]
        positions = [skew.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("needs.changes.outputs.run_rollout == 'true'", skew)
        self.assertIn("needs: [changes, checks, build-images]", skew)
        rolling = block(workflow, "\n  rolling-restart:\n", "\n  spaces:\n")
        steps = ["ci-ownership.py register",
                 "run: bash tests/local.sh prepare", "run: bash tests/local.sh up",
                 "run: bash tests/local.sh rolling-restart-two-node", "if: always()",
                 "ci-ownership.py cleanup"]
        positions = [rolling.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        for setting in ["needs.changes.outputs.run_rollout == 'true'",
                        "DEPLOYMENT_MODE: multi-node",
                        'ENTRYWAY_PROFILE_NODE_COUNT: "2"',
                        "DATABASE_BACKEND: postgresql"]:
            self.assertIn(setting, rolling)
        spaces = block(workflow, "\n  spaces:\n", "\n  ci-gate:\n")
        steps = ["ci-ownership.py register",
                 "run: bash tests/local.sh prepare", "run: bash tests/local.sh up",
                 "run: bash tests/local.sh spaces-qualification", "if: always()",
                 "ci-ownership.py cleanup"]
        positions = [spaces.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("needs.changes.outputs.run_spaces == 'true'", spaces)
        self.assertIn("needs: [changes, checks, build-images]", spaces)
        local = (source / "tests/local.sh").read_text()
        for where in [
            block(local, "case \"$command\" in\n  fresh|", "\n"),
            block(local, "    for step in \"$@\"; do\n      case \"$step\" in\n", "\n"),
            block(local, "Usage: ", "\n"),
        ]:
            self.assertRegex(where, r"(?<![a-z-])spaces-qualification(?![a-z-])")
        gate = workflow.split("\n  ci-gate:\n", 1)[1]
        for job in ["changes", "checks", "unit-tests", "transfer-helpers",
                    "database-pg", "browser-account", "browser-oauth",
                    "migration", "faults", "process-crash", "registry", "incoming-journey",
                    "incoming-failures", "public-return", "profiles", "profiles-assert", "registry-skew", "rolling-restart", "spaces", "image"]:
            self.assertIn(job, gate)

    def test_incoming_failure_phases_and_restart_proof(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        self.assertRegex(local, r"start_group incoming \S+ incoming-public-journey incoming-public-failures\n")
        block = local.split("\n  incoming-public-failures)\n", 1)[1].split("\n    ;;\n", 1)[0]
        steps = ['rm -rf -- "$failure_state"', "cases=0", "failures cases || cases=$?",
                 "failures before-restart", "started=$(entryway_started)",
                 "compose restart entryway", "compose up -d --wait entryway",
                 "restarted=$(entryway_started)", '"$restarted" != "$started"',
                 "failures after-restart", '(( cases == 0 )) || exit "$cases"']
        positions = [block.index(step) for step in steps]
        self.assertEqual(positions, sorted(positions))
        self.assertTrue(block.rstrip().endswith('(( cases == 0 )) || exit "$cases"'))
        self.assertEqual(block.count("failures cases"), 1)

    def test_registry_gates_are_selectable_and_grouped(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        self.assertRegex(local, r"start_group registry \S+ registry-placement registry-mode-change registry-rotation\n")
        top = block(local, "case \"$command\" in\n  fresh|", "\n")
        group = block(local, "    for step in \"$@\"; do\n      case \"$step\" in\n", "\n")
        usage = block(local, "Usage: ", "\n")
        for target in ["registry-placement", "registry-mode-change", "registry-rotation"]:
            for where in [top, group, usage]:
                self.assertRegex(where, rf"(?<![a-z-]){target}(?![a-z-])")
        phases = block(local, "\n  registry-placement)\n", "\n    ;;\n")
        order = ["placement accounts", "lifecycle pds1 drain", "placement drained",
                 "lifecycle pds1 enable", "compose stop pds1", "wait-unhealthy pds1",
                 "placement unhealthy", "compose up -d --wait pds1", "placement recovered"]
        positions = [phases.rindex(step) for step in order]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("placement_restore", phases.split("trap '", 1)[1].split("' EXIT", 1)[0])
        change = block(local, "\n  registry-mode-change)\n", "\n    ;;\n")
        order = ["mode_phase prepare", "stage pds1 mode staged --expect-blocked",
                 "mode_phase finish-claimed", "change_mode staged", "activeRevision=2 staged=true",
                 "mode_phase after-staged", "change_mode stock", "activeRevision=3 staged=false",
                 "mode_phase after-stock"]
        positions = [change.rindex(step) for step in order]
        self.assertEqual(positions, sorted(positions))
        steps = block(change, "    change_mode() {\n", "    }\n")
        order = ["stage pds1 mode", "compose restart pds1", "compose up -d --wait pds1",
                 "promote pds1 --mode-declared", "restart_entryway_observed", "wait-healthy pds1"]
        positions = [steps.index(step) for step in order]
        self.assertEqual(positions, sorted(positions))
        rotation = block(local, "\n  registry-rotation)\n", "\n    ;;\n")
        order = ["rotation_phase seed", "rotate_secret outbound pds2", "registry_admin stage pds2 outbound",
                 "restart_pds2\n    promote_changing outbound", "rotation_phase after-outbound",
                 "inbound-rotation=proves-stored-verifier-only", "rotate_secret inbound pds2", "registry_admin stage pds2 inbound",
                 "restart_pds2\n    # Let health settle after the restart before the probe.\n    registry_admin wait-healthy pds2\n    credential_probe inbound pds2 1 2 3 --expect staged",
                 "promote_changing inbound", "--expect promoted", "revoked=$(registry_admin revoke-callback pds2 2)", "CALLBACK_NOT_REVOKED",
                 "--expect revoked", "rotate_secret keyring-add", "restart_entryway_observed\n    assert_entryway_ready",
                 "registry_admin rewrap", "rotate_secret keyring-retire sandbox",
                 "restart_entryway_observed\n    assert_entryway_ready\n    credential_probe outbound pds1\n    credential_probe outbound pds2",
                 "rotation_phase after-keyring"]
        positions = [rotation.index(step) for step in order]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("previous-", rotation.split("trap '", 1)[0])
        self.assertIn("rotation_cleanup", rotation.split("trap '", 1)[1].split("' EXIT", 1)[0])
        restart = block(local, "restart_entryway_observed() {\n", "\n}\n")
        self.assertIn("RESTART_NOT_OBSERVED", restart)

    def test_local_acceptance_targets_are_selectable_and_ordered(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        ci = (source / ".github/workflows/ci.yml").read_text()
        top = block(local, "case \"$command\" in\n  fresh|", "\n")
        group = block(local, "    for step in \"$@\"; do\n      case \"$step\" in\n", "\n")
        usage = block(local, "Usage: ", "\n")
        fresh = block(local, "\n  fresh)\n", "\n    ;;\n")
        start_groups = [line for line in fresh.splitlines() if line.strip().startswith("start_group ")]
        self.assertTrue(start_groups)
        for target in [
            "registry-placement-two-node",
            "incoming-mode-change",
            "incoming-staged-drain",
            "spaces-upgrade-drill",
        ]:
            for where in [top, group, usage]:
                self.assertRegex(where, rf"(?<![a-z-]){target}(?![a-z-])")
            # Local acceptance only: neither is a CI gate or part of `fresh`.
            self.assertNotIn(target, ci)
            for line in start_groups:
                self.assertNotRegex(line, rf"(?<![a-z-]){target}(?![a-z-])")
        # Each runs alone in its own group, which exports the profile or build.
        self.assertIn('if [[ "$step" == incoming-mode-change || "$step" == incoming-staged-drain ]]; then', local)
        self.assertIn('echo "$step runs in its own fresh group"', local)
        self.assertIn("echo 'spaces-upgrade-drill runs in its own fresh group'", local)
        self.assertRegex(local, r"registry-placement-two-node \]\]; then\n\s+\(\( \$# == 1 \)\)")
        staged_drain = block(local, "\n  _incoming-staged-drain-run)\n", "\n    ;;\n")
        staged_order = [
            "staged_drain_phase setup",
            "registry_admin drain-start pds1 pds2",
            "staged_drain_phase draining",
            "wait-drain pds1 state=active complete=1 admitted=1",
            "retirement-status pds1 references=blocked claimedArrivals=1 provisioning=1 active=0 retainedSources=1",
            "retire-refused pds1 PdsRetirementBlocked",
            "registry_admin drain-cancel pds1",
            "restart_entryway_observed\n    staged_drain_phase recover",
            "retirement-status pds1 references=blocked active=1 claimedArrivals=0 retainedSources=1",
        ]
        staged_positions = [staged_drain.index(step) for step in staged_order]
        self.assertEqual(staged_positions, sorted(staged_positions))
        self.assertGreater(
            staged_drain.rindex("retire-refused pds1 PdsRetirementBlocked"),
            staged_positions[-1],
        )
        run = block(local, "\n  _incoming-mode-change-run)\n", "\n    ;;\n")
        order = ["registry_admin show pds1 activeRevision=1 staged=false", "mode_phase unclaimed",
                 "change_mode staged", "activeRevision=2 staged=true", "mode_phase after-staged",
                 "mode_phase staged-claim", "stage pds1 mode stock --expect-blocked",
                 "restart_entryway_observed\n    mode_phase staged-finish", "change_mode stock",
                 "activeRevision=3 staged=false", "mode_phase after-stock"]
        positions = [run.rindex(step) for step in order]
        self.assertEqual(positions, sorted(positions))
        steps = block(run, "    change_mode() {\n", "    }\n")
        order = ["stage pds1 mode", "compose restart pds1", "compose up -d --wait pds1",
                 "promote pds1 --mode-declared", "restart_entryway_observed", "wait-healthy pds1"]
        positions = [steps.index(step) for step in order]
        self.assertEqual(positions, sorted(positions))

    def test_transfer_history_enrolls_and_enables_all_fixture_hosts(self):
        source = Path(__file__).resolve().parents[2]
        configure = (source / "tests/support/configure.mjs").read_text()
        enroll = (source / "tests/support/enroll-registry.mjs").read_text()
        local = (source / "tests/local.sh").read_text()
        self.assertIn('["pds1", "pds2", ...(historyMode ? ["pds-history-c"] : [])]', configure)
        self.assertIn('const config = await readSandboxConfig();', enroll)
        self.assertIn('for (const [index, host] of hosts.entries())', enroll)
        self.assertIn('for (const host of hosts)', enroll)
        self.assertIn('assert.equal(row.lifecycle, "enabled"', enroll)
        transfer = block(local, "  transfer-history)\n", "\n    ;;\n")
        self.assertIn("export ENTRYWAY_TRANSFER_HISTORY=1", transfer)

    def test_managed_return_profile_is_owned_and_restart_is_ordered(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        run = (source / "tests/support/run-managed-return-restart.sh").read_text()
        public = block(local, "  managed-return-restart)\n", "\n    ;;\n")
        self.assertIn("ENTRYWAY_TRANSFER_HISTORY=1 DATABASE_BACKEND=sqlite DEPLOYMENT_MODE=single-node", public)
        self.assertIn("fresh-group _managed-return-restart-run", public)
        internal = block(local, "  _managed-return-restart-run)\n", "\n    ;;\n")
        increasing(internal, ["require_state", "managed-return-owner-guard.mjs", "run-managed-return-restart.sh"])
        increasing(run, ["managed-return-owner-guard.mjs", "compose up -d --no-deps --force-recreate entryway", "wait_file \"$directory/ready.json\"", "managed-return-controller-cli.mjs arm", "wait_file \"$directory/plc-return-fault.json\"", "managed-return-controller-cli.mjs cut", "kill --signal KILL", "start \"$primary\"", "managed-return-controller-cli.mjs restart", "wait_file \"$directory/completed.json\"", "managed-return-controller-cli.mjs final"])
        for mutation in ["compose up -d --no-deps --force-recreate entryway", "kill --signal KILL", 'start "$primary"']:
            lines = run.splitlines()
            index = next(i for i, line in enumerate(lines) if mutation in line)
            self.assertEqual(lines[index - 1], "guard_owned || exit 1", mutation)
        self.assertIn("managed-return-compose-guard.mjs", block(run, "guard_owned() {\n", "\n}\n"))
        self.assertIn('== "$volume"', run)
        self.assertIn('== "$primary"', run)
        self.assertIn('false 137', run)

    def test_managed_return_rejects_wrong_context_and_occupied_projects_before_mutation(self):
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "tests/local.sh", self.root / "tests/local.sh")
        for command in [["managed-return-restart"], ["fresh-group", "_managed-return-restart-run"]]:
            with self.subTest(command=command, condition="wrong-context"):
                self.calls.unlink(missing_ok=True)
                result = subprocess.run(["bash", str(self.root / "tests/local.sh"), *command], env={**self.env, "ENTRYWAY_DOCKER_CONTEXT": "default"}, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.calls.exists())
            for resource in ["container", "volume", "network", "image"]:
                with self.subTest(command=command, resource=resource):
                    self.calls.unlink(missing_ok=True)
                    result = subprocess.run(["bash", str(self.root / "tests/local.sh"), *command], env={**self.env, "SANDBOX_PROJECT": "hypercerts-entryway-foreign", "LEAK_RESOURCE": resource}, capture_output=True, text=True, timeout=30)
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    calls = self.calls.read_text()
                    self.assertNotIn(" compose ", calls)
                    self.assertNotIn("hypercerts-entryway-foreign", calls)

    def test_managed_return_internal_entry_requires_launcher_allocation(self):
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "tests/local.sh", self.root / "tests/local.sh")
        fixture = {"SANDBOX_PROJECT": "hypercerts-entryway-group-foreign", "SANDBOX_CHECKOUT": str(self.root / "tests/.runtime/foreign")}
        for label, missing in [("neither", []), ("manifest only", ["MANAGED_RETURN_ALLOCATION_TOKEN"])]:
            with self.subTest(entry="local", condition=label):
                self.calls.unlink(missing_ok=True)
                env = {**self.env, **fixture, "MANAGED_RETURN_OWNER_MANIFEST": str(self.root / "missing.json")}
                for name in missing + ([] if missing else ["MANAGED_RETURN_OWNER_MANIFEST"]):
                    env.pop(name, None)
                result = subprocess.run(["bash", str(self.root / "tests/local.sh"), "_managed-return-restart-run"], env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.calls.exists())
        with self.subTest(entry="local", condition="forged manifest for prepare"):
            self.calls.unlink(missing_ok=True)
            result = subprocess.run(["bash", str(self.root / "tests/local.sh"), "prepare"], env={**self.env, **fixture, "MANAGED_RETURN_OWNER_MANIFEST": str(self.root / "missing.json"), "MANAGED_RETURN_ALLOCATION_TOKEN": "a" * 64}, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.calls.exists())
        with self.subTest(entry="restart script"):
            self.calls.unlink(missing_ok=True)
            result = subprocess.run(["bash", str(source / "tests/support/run-managed-return-restart.sh")], env={**self.env, **fixture}, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 2)
            self.assertFalse(self.calls.exists())

    def test_real_managed_return_allocation_passes_owner_guard_and_foreign_is_rejected(self):
        source = Path(__file__).resolve().parents[2]
        (self.root / "tests/atmosphere").mkdir(exist_ok=True)
        for name in ["local.sh", "support/managed-return-owner-guard.mjs", "support/managed-return-compose-guard.mjs"]:
            shutil.copy(source / "tests" / name, self.root / "tests" / name)
        reached = self.root / "prepare-reached"
        stub = self.root / "tests/atmosphere/prepare.sh"
        stub.write_text(f'#!/bin/bash\ntouch "{reached}"\nexit 1\n')
        stub.chmod(0o755)
        env = {k: v for k, v in self.env.items() if not k.startswith(("SANDBOX_", "MANAGED_RETURN_"))}
        with self.subTest(condition="launcher-minted allocation"):
            self.calls.unlink(missing_ok=True)
            result = subprocess.run(["bash", str(self.root / "tests/local.sh"), "managed-return-restart"], env=env, capture_output=True, text=True, timeout=60)
            self.assertTrue(reached.exists(), result.stdout + result.stderr)
            self.assertNotIn("ownership not established", (result.stdout + result.stderr).lower())
            self.assertNotRegex(self.calls.read_text(), r" (up|down|kill|start) ")
        for resource in ["container", "volume", "network", "image"]:
            with self.subTest(condition="occupied", resource=resource):
                reached.unlink(missing_ok=True)
                self.calls.unlink(missing_ok=True)
                result = subprocess.run(["bash", str(self.root / "tests/local.sh"), "managed-return-restart"], env={**env, "LEAK_RESOURCE": resource}, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(reached.exists())
                self.assertNotRegex(self.calls.read_text(), r" (up|down|kill|start) ")

    def test_both_owned_cutpoints_promote_staged_revision_before_browser(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        helper = block(local, "promote_staged_incoming_host() {\n", "\n}\n")
        increasing(helper, ["guard_incoming_owner state", "guard_incoming_compose",
                            "registry_admin stage pds1 mode staged", "compose restart pds1",
                            "compose up -d --wait pds1", "registry_admin promote pds1 --mode-declared",
                            "registry_admin wait-healthy pds1", "registry_admin show pds1 activeRevision=2 staged=true"])
        self.assertGreaterEqual(helper.count("guard_incoming_owner state"), 3)
        self.assertGreaterEqual(helper.count("guard_incoming_compose"), 3)
        cutpoints = block(local, "  _incoming-before-signed-submit-run|_incoming-after-signed-publication-run)\n", "\n    ;;\n")
        increasing(cutpoints, ["guard_incoming_owner state", "guard_incoming_compose", "cutpoint=before",
                               "_incoming-after-signed-publication-run", "cutpoint=after",
                               "promote_staged_incoming_host", "run-incoming-before-signed-submit.sh"])

    def test_every_sandbox_enrolls_before_any_step(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        workflow = (source / ".github/workflows/ci.yml").read_text()
        runner = (source / "tests/support/run-resilience-profile.sh").read_text()
        check_enrollment_ordering(local, workflow, runner)
        enroll = '    "$root/tests/local.sh" registry-enroll\n'
        prepare = '    "$run_root/tests/local.sh" prepare\n'
        enter = '    "$run_root/tests/local.sh" up\n'
        mutations = {
            "enroll before build": local.replace(enroll, "", 1).replace(
                "    compose build ", enroll + "    compose build ", 1),
            "swapped prepare and up": local.replace(prepare, "    @prepare@\n", 1).replace(enter, prepare, 1).replace("    @prepare@\n", enter, 1),
            "step before up": local.replace(enter, "    echo \"== $step\"\n" + enter, 1),
            "bootstrap without state": local.replace(
                "registry-stock-check)\n    require_state\n", "registry-stock-check)\n", 1),
        }
        for name, mutated in mutations.items():
            self.assertNotEqual(mutated, local, name)
            with self.assertRaises(AssertionError, msg=name):
                check_enrollment_ordering(mutated, workflow, runner)
        swapped = workflow.replace("run: bash tests/local.sh prepare", "run: bash tests/local.sh @", 1)
        swapped = swapped.replace("run: bash tests/local.sh up", "run: bash tests/local.sh prepare", 1)
        swapped = swapped.replace("tests/local.sh @", "tests/local.sh up", 1)
        early = workflow.replace("        run: bash tests/local.sh up\n",
                                 "        run: bash tests/local.sh browser\n        run: bash tests/local.sh up\n", 1)
        quoted = workflow.replace("        run: bash tests/local.sh up\n",
                                  "        run: bash tests/local.sh \"browser\"\n        run: bash tests/local.sh up\n", 1)
        expression = workflow.replace("        run: bash tests/local.sh up\n",
                                      "        run: bash tests/local.sh \"$target\"\n        run: bash tests/local.sh up\n", 1)
        extra_job = workflow.replace("\n  ci-gate:\n",
                                     "\n  extra:\n    steps:\n      - run: bash tests/local.sh up\n      - run: bash tests/local.sh prepare\n"
                                     "\n  ci-gate:\n", 1)
        no_up = workflow.replace("run: bash tests/local.sh up", "run: bash tests/local.sh enroll", 1)
        for name, mutated in {"job order": swapped, "job target before up": early,
                              "quoted target before up": quoted, "unreadable target": expression,
                              "a new live job is checked": extra_job, "a job stops entering": no_up}.items():
            self.assertNotEqual(mutated, workflow, name)
            with self.assertRaises(AssertionError, msg=name):
                check_enrollment_ordering(local, mutated, runner)
        reordered = runner.replace('  run up "$root/tests/local.sh" up\n', "", 1).replace(
            "  run prepare ", '  run up "$root/tests/local.sh" up\n  run prepare ', 1)
        with self.assertRaises(AssertionError):
            check_enrollment_ordering(local, workflow, reordered)

    def test_registry_bootstrap_fixture_leaves_main_registry_files_alone(self):
        source = Path(__file__).resolve().parents[2]
        fixture = (source / "tests/support/prepare-registry-bootstrap.mjs").read_text()
        for main_file in ["registry-keyring.json", "registry-targets.json", "health-contacts.json"]:
            self.assertNotRegex(fixture, rf'"{re.escape(main_file)}"', main_file)
            self.assertIn(f'"bootstrap-{main_file}"', fixture)
        runner = (source / "tests/support/run-registry-bootstrap.sh").read_text()
        self.assertIn("main-keyring=unchanged", runner)
        self.assertIn("main-keyring=changed", runner)

    def test_rolling_restart_is_selectable_and_restarts_one_node_at_a_time(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        top = block(local, "case \"$command\" in\n  fresh|", "\n")
        group = block(local, "    for step in \"$@\"; do\n      case \"$step\" in\n", "\n")
        usage = block(local, "Usage: ", "\n")
        for where in [top, group, usage]:
            self.assertRegex(where, r"(?<![a-z-])rolling-restart-two-node(?![a-z-])")
        self.assertIn('"$step" == account-lifecycle-two-node || "$step" == rolling-restart-two-node || "$step" == registry-placement-two-node ]]; then', local)
        target = block(local, "\n  rolling-restart-two-node)\n", "\n    ;;\n")
        increasing(target, ["rolling-restart-loop.mjs", "ROLLING_RESTART_TWO_NODE=1",
                            "roll_node entryway first", "roll_node entryway-replica second",
                            'wait "$browser_pid"', "rolling-restart-verdict.mjs"])
        roll = block(target, "    roll_node() {\n", "\n    }\n")
        self.assertIn("wait_profile_ingress_ready", roll)
        self.assertIn("RESTART_NOT_OBSERVED", roll)
        self.assertRegex(target, r"trap '[^']*rolling_cleanup[^']*' EXIT")
        self.assertEqual(local.count("wait_profile_ingress_ready() {"), 1)
        self.assertLess(local.index("wait_profile_ingress_ready() {"), local.index("\n  registry-enroll)\n"))

    def test_registry_skew_gate_is_selectable_and_ordered(self):
        source = Path(__file__).resolve().parents[2]
        local = (source / "tests/local.sh").read_text()
        top = block(local, "case \"$command\" in\n  fresh|", "\n")
        group = block(local, "    for step in \"$@\"; do\n      case \"$step\" in\n", "\n")
        usage = block(local, "Usage: ", "\n")
        for where in [top, group, usage]:
            self.assertRegex(where, r"(?<![a-z-])registry-skew(?![a-z-])")
        target = block(local, "\n  registry-skew)\n", "\n    ;;\n")
        self.assertIn("require_state", target)
        self.assertIn('run-registry-bootstrap.sh" skew', target)
        runner = (source / "tests/support/run-registry-bootstrap.sh").read_text()
        skew = block(runner, '\nif [[ "$mode" == skew ]]; then\n', "\nfi\n")
        increasing(skew, ["createdb -U authority_owner", "registry-serving.mjs activate",
                          "skew activation-stale", "roll bootstrap-a",
                          "skew activation-one-restarted", "roll bootstrap-b",
                          "skew activation-converged", "registry-serving.mjs verify",
                          "prepare-registry-skew.mjs", "skew policy-added-skewed",
                          "skew policy-added-converged", "skew policy-changed-skewed",
                          "skew policy-changed-converged", "skew policy-reauthorized",
                          "skew contacts-skewed\n", "skew contacts-skewed-incident",
                          "skew contacts-skewed-recovered", "skew contacts-converged\n",
                          "skew contacts-converged-incident",
                          "skew contacts-converged-recovered",
                          "skew keyring-added-skewed", "early-key-removal=refused-at-start",
                          "skew keyring-lagging-withdrawn", "skew keyring-added-converged",
                          "skew keyring-retired-skewed", "skew keyring-retired-converged",
                          "skew keyring-same-id-skewed", "skew keyring-same-id-converged"])
        for marker in ["code=EARLY_KEY_REMOVAL_NOT_REFUSED", '--name "$early_name"',
                       'rm --force "$early_name"', 'rm -rf "$early_log"']:
            self.assertIn(marker, skew)
        for line in skew.splitlines():
            if "early_log" in line:
                for banned in ["cat ", "artifacts", "SANDBOX_CHECKOUT"]:
                    self.assertNotIn(banned, line)
        increasing(skew, ["pds_down\n", "skew contacts-skewed-incident", "pds_up\n",
                          "skew contacts-skewed-recovered"])
        converged = skew.split("skew contacts-converged\n", 1)[1]
        increasing(converged, ["pds_down\n", "skew contacts-converged-incident", "pds_up\n",
                               "skew contacts-converged-recovered"])
        prepare = (source / "tests/support/prepare-registry-skew.mjs").read_text()
        self.assertEqual(set(re.findall(r'readFile\(\s*"(/config/[^"]+)"', prepare)),
                         {"/config/bootstrap-registry-targets.json", "/config/outbound-pds1.json",
                          "/config/bootstrap-health-contacts.json",
                          "/config/bootstrap-registry-keyring.json"})
        self.assertEqual(set(re.findall(r'writeFile\(\s*"(/config/[^"]+)"', prepare)),
                         {"/config/skew-registry-targets-added.json",
                          "/config/skew-registry-targets-changed.json",
                          "/config/skew-health-contacts-changed.json",
                          "/config/skew-registry-keyring-next.json",
                          "/config/skew-registry-keyring-final.json",
                          "/config/skew-registry-keyring-forged.json"})
        self.assertEqual(prepare.count("/config/"), 10)
        self.assertNotIn("`/config/", prepare)
        self.assertNotIn("'/config/", prepare)
        self.assertEqual(prepare.count("mode: 0o600"), 6)
        fixture_files = next(line for line in runner.splitlines() if line.startswith("fixture_files=("))
        self.assertIn("tests/atmosphere/registry-skew.mjs", fixture_files)
        self.assertIn('"${ENTRYWAY_RUNTIME_IMAGE:-$SANDBOX_PROJECT:local}"', runner)
        self.assertEqual(runner.count("compose build test"), 1)
        guard = runner.split("compose build test", 1)[0].rsplit("\nif ", 1)[1]
        self.assertIn("ENTRYWAY_PREBUILT_RUNTIME", guard.split("\n", 1)[0])

    def test_repeated_scoped_cleanup(self):
        for _ in range(2):
            self.assertEqual(self.ownership("cleanup", COMPOSE_PROFILES="unrelated").returncode, 0)
        calls = self.calls.read_text()
        self.assertEqual(calls.count("down --volumes --remove-orphans | profiles=*"), 2)
        self.assertIn("label=com.docker.compose.project=hypercerts-entryway-parent", calls)
        self.assertNotIn("prune", calls)

    def test_cleanup_and_inspection_failures(self):
        for environment in [{"CLEANUP_EXIT": "7"}, {"INSPECT_EXIT": "9"},
                            *({"LEAK_RESOURCE": resource} for resource in ("container", "network", "volume"))]:
            self.assertNotEqual(self.ownership("cleanup", **environment).returncode, 0)

    def test_partial_child_registered_before_provision(self):
        self.assertEqual(self.ownership("register", str(self.root / "tests/.runtime/child"),
                                        "hypercerts-entryway-child").returncode, 0)
        self.assertEqual(self.ownership("cleanup").returncode, 0)
        self.assertIn("label=com.docker.compose.project=hypercerts-entryway-child", self.calls.read_text())

    def test_foreign_project_refused_before_docker(self):
        (self.checkout / "state").mkdir()
        (self.checkout / "state/manifest.json").write_text('{"project":"someone-else"}')
        self.assertNotEqual(self.ownership("cleanup").returncode, 0)
        self.assertFalse(self.calls.exists())

    def test_outside_checkout_refused(self):
        self.assertNotEqual(self.ownership("register", str(self.root / "foreign"),
                                           "hypercerts-entryway-child").returncode, 0)

    def test_invalid_records_fail_before_any_docker(self):
        original = json.loads(self.manifest.read_text())
        outside = self.root / "foreign"
        outside.mkdir()
        for checkout in [str(self.checkout / "../../../../foreign"), str(self.root / "tests/.runtime/link")]:
            link = self.root / "tests/.runtime/link"
            if not link.exists():
                link.symlink_to(outside, target_is_directory=True)
            record = {**original, "projects": [*original["projects"], {"checkout": checkout, "project": "hypercerts-entryway-child"}]}
            self.manifest.write_text(json.dumps(record))
            self.assertNotEqual(self.ownership("cleanup").returncode, 0)
            self.assertFalse(self.calls.exists())
        self.manifest.write_text(json.dumps({**original, "projects": [*original["projects"], {}]}))
        self.assertNotEqual(self.ownership("cleanup").returncode, 0)
        self.assertFalse(self.calls.exists())

    def test_sandbox_file_symlinks_refused(self):
        outside = self.root / "outside"
        outside.write_text('{"project":"hypercerts-entryway-parent"}')
        for name in ["state/manifest.json", "compose.yaml"]:
            path = self.checkout / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.unlink(missing_ok=True)
            path.symlink_to(outside)
            self.assertNotEqual(self.ownership("cleanup").returncode, 0)
            self.assertFalse(self.calls.exists())
            path.unlink()

    def test_predictable_temporary_symlink_not_used(self):
        target = self.root / "target"
        target.write_text("untouched")
        self.manifest.with_suffix(".tmp").symlink_to(target)
        self.assertEqual(self.ownership("register", str(self.root / "tests/.runtime/child"),
                                        "hypercerts-entryway-child").returncode, 0)
        self.assertEqual(target.read_text(), "untouched")

    def test_context_mismatch_refused(self):
        self.assertNotEqual(self.ownership("cleanup", ENTRYWAY_DOCKER_CONTEXT="default").returncode, 0)
        self.assertFalse(self.calls.exists())

    def test_rootless_guard_ignores_docker_host(self):
        self.assertEqual(self.guard(DOCKER_HOST="tcp://foreign:2375").returncode, 0)
        self.assertNotEqual(self.guard(ENDPOINT="unix:///var/run/docker.sock").returncode, 0)
        self.assertNotEqual(self.guard(SECURITY='["name=seccomp"]').returncode, 0)

    def test_explicit_default_guard(self):
        self.assertEqual(self.guard(ENTRYWAY_DOCKER_CONTEXT="default",
                                    ENDPOINT="unix:///var/run/docker.sock", SECURITY='["name=seccomp"]').returncode, 0)
        self.assertNotEqual(self.guard(ENTRYWAY_DOCKER_CONTEXT="default").returncode, 0)
        self.assertNotEqual(self.guard(ENTRYWAY_DOCKER_CONTEXT="foreign").returncode, 0)

    def test_incoming_native_coverage_is_explicit_and_unique(self):
        source = Path(__file__).resolve().parents[2]
        package = json.loads((source / "package.json").read_text())
        helpers = ["tests/support/managed-create-barrier.test.mjs",
                   "tests/support/helpers/mailpit.test.mjs",
                   "tests/support/helpers/stock-plc-mailpit.test.mjs",
                   "tests/support/helpers/incoming-public-io.test.mjs",
                   "tests/support/helpers/incoming-journey.test.mjs",
                   "tests/support/helpers/departure-facts.test.mjs",
                   "tests/support/registry-request-hook.test.mjs",
                   "tests/atmosphere/project-incoming-access.test.mjs",
                   "tests/atmosphere/registry-http.test.mjs",
                   "tests/support/registry-admin.test.mjs",
                   "tests/support/rolling-restart-verdict.test.mjs"]
        self.assertEqual(package["scripts"]["test:incoming-helpers"].split(),
                         ["node", "--test", *helpers])
        workflow = (source / ".github/workflows/ci.yml").read_text()
        native_jobs = workflow.split("  build-images:", 1)[0]
        for script in ["test:unit", "test:incoming-helpers", "test:transfer-helpers",
                       "test:incoming-reconciliation",
                       "test:registry-transport", "test:pds-cli"]:
            self.assertEqual(native_jobs.count(f"run: npm run {script}\n"), 1)
        self.assertEqual(package["scripts"]["test:pds-cli"].split(),
                         ["node", "--test",
                          "tests/support/export-pds-accounts.test.mjs",
                          "tests/support/import-pds-accounts.test.mjs"])
        transport = ["tests/atmosphere/existing-registry-routing.test.mjs",
                     "tests/atmosphere/incoming-registry-stock.test.mjs",
                     "tests/atmosphere/unbound-registry-key.test.mjs"]
        self.assertEqual(package["scripts"]["test:registry-transport"].split(),
                         ["node", "--test", *transport])
        for transport_test in transport:
            self.assertNotIn(transport_test, helpers)
        discovery = subprocess.run(["node", "--input-type=module", "-e",
            "import {discoverContracts} from './tests/support/discover-contracts.mjs';"
            "console.log(JSON.stringify(discoverContracts(undefined,{unit:true})))"],
            cwd=source, capture_output=True, text=True, check=True)
        files = json.loads(discovery.stdout)
        self.assertEqual(len(files), len(set(files)))
        for name in ["storage", "admission", "handoff", "composition"]:
            filename = f"incoming-{name}.test.mjs" if name == "handoff" else f"incoming-arrival-{name}.test.mjs"
            self.assertEqual(files.count(f"tests/contracts/{filename}"), 1)
        replay = "tests/contracts/incoming-arrival-reconciliation.test.mjs"
        self.assertNotIn(replay, files)
        self.assertEqual(package["scripts"]["test:incoming-reconciliation"].split(),
                         ["node", "--test", replay])
        self.assertNotIn("tests/contracts/incoming-public-mechanisms.test.mjs", files)
        for helper in helpers:
            self.assertNotIn(helper, files)
        self.assertNotIn("tests/support/helpers/incoming-arrival-restart.mjs", files)

    def test_contract_runner_isolates_reconciliation_and_preserves_failures(self):
        source = Path(__file__).resolve().parents[2]
        for directory in ["src", "tests/contracts"]:
            (self.root / directory).mkdir(parents=True, exist_ok=True)
        for filename in ["run-contracts.mjs", "discover-contracts.mjs"]:
            shutil.copy(source / "tests/support" / filename, self.root / "tests/support" / filename)
        (self.root / "tests/contracts/account-access.test.mjs").write_text('''
import assert from 'node:assert/strict';
import test from 'node:test';
import {appendFileSync} from 'node:fs';
test('shared batch', () => {
  appendFileSync('executed', 'shared\\n');
  assert.ok(!process.execArgv.includes('--test-isolation=none'));
  assert.notEqual(process.env.FAIL_SUITE, 'shared');
});
''')
        (self.root / "tests/contracts/incoming-arrival-reconciliation.test.mjs").write_text('''
import assert from 'node:assert/strict';
import test from 'node:test';
import {appendFileSync} from 'node:fs';
import {fork} from 'node:child_process';
test('fresh batch', async () => {
  appendFileSync('executed', 'fresh\\n');
  assert.ok(!process.execArgv.includes('--test-isolation=none'));
  const flags = await new Promise((resolve, reject) => {
    const child = fork('./worker.mjs', {silent: true});
    let received;
    child.on('message', value => { received = value; });
    child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve(received) : reject(Error(`WorkerExit:${code}`)));
  });
  assert.ok(!flags.includes('--test-isolation=none'));
  assert.notEqual(process.env.FAIL_SUITE, 'fresh');
});
''')
        (self.root / "worker.mjs").write_text('process.send(process.execArgv);')
        for failed in ["", "shared", "fresh"]:
            with self.subTest(failed=failed):
                result = subprocess.run(["node", "tests/support/run-contracts.mjs"], cwd=self.root,
                                        env={**self.env, "FAIL_SUITE": failed},
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 1 if failed else 0, result.stdout + result.stderr)
                executed = self.root / "executed"
                self.assertEqual(executed.read_text().splitlines(), ["shared", "fresh"])
                executed.unlink()
                for report, title in [("contracts-junit.xml", "shared batch"),
                                      ("contracts-reconciliation-junit.xml", "fresh batch")]:
                    self.assertIn(title, (self.root / "artifacts" / report).read_text())
        result = subprocess.run(["node", "tests/support/run-contracts.mjs", "--unit"], cwd=self.root,
                                env={**self.env, "FAIL_SUITE": "fresh"},
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.root / "executed").read_text().splitlines(), ["shared"])
        self.assertIn('shared batch', (self.root / "artifacts/unit-junit.xml").read_text())

    def test_incoming_live_phase_uses_owned_access_and_real_suite(self):
        source = Path(__file__).resolve().parents[2]
        controller = (source / "tests/local.sh").read_text()
        phase = controller.split("  incoming-public-mechanisms|incoming-arrival-live)", 1)[1].split("    ;;", 1)[0]
        self.assertIn("require_state", phase)
        self.assertIn("prepare_incoming_access", phase)
        self.assertIn('suite=incoming-arrival-live', phase)
        self.assertIn('INCOMING_PROJECT=$project', phase)
        self.assertIn('INCOMING_ACCESS_PATH=/run/incoming-access.json', phase)
        self.assertIn('tests/contracts/$suite.test.mjs', phase)
        suite = (source / "tests/contracts/incoming-arrival-live.test.mjs").read_text()
        self.assertIn('creation-lost', suite)
        self.assertIn('pause-lost', suite)

    def test_live_controller_shell_syntax(self):
        source = Path(__file__).resolve().parents[2]
        for script in [source / "tests/local.sh", *sorted((source / "tests/support").glob("*.sh"))]:
            with self.subTest(script=script.name):
                result = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_summary_does_not_publish_payloads(self):
        source = Path(__file__).resolve().parents[2]
        result = subprocess.run(["python3", str(source / "scripts/ci-summary.py")],
                                input='OTP 123456\naccess_token=private\nℹ pass 12\n  3 passed (1.2s)\nassertion payload\n',
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout, 'ℹ pass 12\n3 passed (1.2s)\n')

    def test_summary_rejects_non_ascii_digits_payload_and_bad_durations(self):
        source = Path(__file__).resolve().parents[2]
        result = subprocess.run(["python3", str(source / "scripts/ci-summary.py")],
                                input='# pass ١٢\n3 passed (١s)\n3 passed (1s) secret\n3 passed (1..2s)\nℹ duration_ms 1..2\n# tests 12\n3 passed (12ms)\n',
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout, '# tests 12\n3 passed (12ms)\n')

    def test_named_failure_and_docker_context_without_payloads(self):
        source = Path(__file__).resolve().parents[2]
        title = "email OTP onboarding, invalid code, replay, real PDS1 write and OAuth refresh"
        result = subprocess.run(["python3", str(source / "scripts/ci-summary.py")],
                                input=f'✖ {title} (12ms)\nError response from daemon: secret-token\nERR_ASSERTION: OTP 123456\n',
                                capture_output=True, text=True, check=True)
        self.assertIn(f"test={title} status=failed", result.stdout)
        self.assertIn("code=DOCKER_OPERATION_FAILED", result.stdout)
        self.assertIn("code=ASSERTION_FAILED", result.stdout)
        self.assertNotIn("secret-token", result.stdout)
        self.assertNotIn("123456", result.stdout)

    def summarize(self, files, report):
        """Run a copy of the summary script over a throwaway tests/ and src/ tree."""
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "scripts/ci-summary.py", self.root / "scripts/ci-summary.py")
        for name, content in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        return subprocess.run(["python3", str(self.root / "scripts/ci-summary.py")], input=report,
                              capture_output=True, text=True, check=True).stdout

    def test_summary_names_typescript_declared_failure(self):
        out = self.summarize({"tests/fixtures/typed.ts": 'test("typed failure title", () => {});\n',
                              "tests/a.test.mjs": "test('known title', () => {});\n"},
                             "✖ typed failure title (3ms)\n✔ typed failure title (3ms)\n"
                             "✔ known title (1ms)\n✔ undeclared passing test (1ms)\n✖ known title (1ms)\n")
        self.assertEqual(out, "test=typed failure title status=failed\ntest=typed failure title status=passed\n"
                              "test=known title status=passed\ntest=known title status=failed\n")

    def test_summary_names_integration_declared_failure(self):
        out = self.summarize({"tests/contracts/live.test.mjs": 'const integration = test;\nintegration(\n  "live title",\n  async () => {},\n);\n'},
                             "✖ live title (3ms)\n")
        self.assertEqual(out, "test=live title status=failed\n")

    def test_summary_names_failed_test_file_by_path(self):
        out = self.summarize({"src/broken/load.test.mjs": "import './missing.mjs';\n"},
                             "✖ src/broken/load.test.mjs (4ms)\n")
        self.assertEqual(out, "test=src/broken/load.test.mjs status=failed\n")

    def test_summary_names_template_title_failure_by_location_file(self):
        out = self.summarize({"tests/contracts/dynamic.test.mjs": "test(`case ${1}`, () => {});\n"},
                             "✖ failing tests:\n\ntest at tests/contracts/dynamic.test.mjs:47:1\n"
                             "✖ case 1 (2ms)\n  Error: token=sk-live-123456\n")
        self.assertEqual(out, "test=tests/contracts/dynamic.test.mjs status=failed\n")

    def test_summary_never_echoes_unrecognised_failure_text(self):
        out = self.summarize({"tests/a.test.mjs": "test('known', () => {});\n"},
                             "✖ password=hunter2 access_token=sk-live-123456 (1ms)\n"
                             "test at ../../etc/passwd:1:1\n✖ token=sk-live-9 (1ms)\n"
                             "test at tests/missing.test.mjs:1:1\n✖ other=secret (1ms)\n")
        self.assertEqual(out, "status=failed identity=unlisted\n" * 3)
        for secret in ["hunter2", "sk-live", "passwd", "missing"]:
            self.assertNotIn(secret, out)

    def test_summary_names_playwright_template_title_by_spec_file(self):
        out = self.summarize(
            {"tests/browser/incoming-public-journey.spec.mjs": "test(`creation ${1}`, async () => {});\n"},
            "  \u2718   5 tests/browser/incoming-public-journey.spec.mjs:252:1 \u203a creation returns tracked credentials for a paused destination (100ms)\n"
            "  1) tests/browser/incoming-public-journey.spec.mjs:252:1 \u203a creation returns tracked credentials for a paused destination \n")
        self.assertEqual(out, "test=tests/browser/incoming-public-journey.spec.mjs status=failed\n" * 2)

    def test_summary_rejects_generated_paths_that_exist(self):
        out = self.summarize({"tests/.runtime/incoming-AbC123/a.test.mjs": "x\n",
                              "tests/artifacts/run-1/b.test.mjs": "x\n",
                              "tests/ok.test.mjs": "test('known', () => {});\n"},
                             "\u2716 tests/.runtime/incoming-AbC123/a.test.mjs (1ms)\n"
                             "\u2716 tests/artifacts/run-1/b.test.mjs (1ms)\n"
                             "test at tests/.runtime/incoming-AbC123/a.test.mjs:1:1\n\u2716 other (1ms)\n")
        self.assertEqual(out, "status=failed identity=unlisted\n" * 3)
        self.assertNotIn("incoming-AbC123", out)
        self.assertNotIn("artifacts", out)

    def test_restart_commands_use_explicit_readiness(self):
        source = Path(__file__).resolve().parents[2]
        text = (source / "tests/support/run-resilience-profile.sh").read_text()
        for restart, readiness, browser in [
            ("graceful-rejoin", "readiness-rejoin", "rejoin"),
            ("kill-rejoin", "readiness-kill-rejoin", "kill-rejoin-browser"),
        ]:
            lines = text.splitlines()
            start = next(index for index, line in enumerate(lines) if line.startswith(f"run {restart} "))
            self.assertTrue(lines[start].endswith(" start entryway"))
            self.assertIn("timeout 30s docker ", lines[start])
            self.assertEqual(lines[start + 1], f"run {readiness} probe ready {readiness}.json")
            self.assertTrue(lines[start + 2].startswith(f"run {browser} browser "))
        self.assertNotIn("start --wait", text)

    def test_summary_prunes_excluded_directories(self):
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "scripts/ci-summary.py", self.root / "scripts/ci-summary.py")
        for directory in ["tests/visible", "tests/.runtime", "src/artifacts", "src/node_modules"]:
            path = self.root / directory
            path.mkdir(parents=True, exist_ok=True)
            (path / "example.mjs").write_text(f'test("{path.name} title", () => {{}});')
        wrapper = '''import os, runpy, sys
original = os.scandir
def scan(path):
    print(f"scanned={path}", file=sys.stderr)
    return original(path)
os.scandir = scan
runpy.run_path(sys.argv[1], run_name="__main__")
'''
        result = subprocess.run(["python3", "-c", wrapper, str(self.root / "scripts/ci-summary.py")],
                                input="✔ visible title\n✔ .runtime title\n✔ artifacts title\n✔ node_modules title\n",
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout, "test=visible title status=passed\n")
        for directory in ["tests/.runtime", "src/artifacts", "src/node_modules"]:
            self.assertNotIn(f"scanned={self.root / directory}", result.stderr)

    def test_repeated_phase_logs_keep_mock_command_output(self):
        source = Path(__file__).resolve().parents[2]
        profile = (source / "tests/support/run-postgresql-profile.sh").read_text()
        probe = profile.split("probe() {", 1)[1].split("\n}", 1)[0]
        commands = [line for line in profile.splitlines()
                    if line.startswith("compose ") and ('/restart.log' in line or '/restore.log' in line)]
        crash = (source / "tests/support/run-process-crash.sh").read_text()
        commands += [line.strip() for line in crash.splitlines() if 'tee ' in line and 'pds-drain.log' in line]
        shutil.copy(source / "scripts/ci-summary.py", self.root / "scripts/ci-summary.py")
        script = '''set -euo pipefail
root="$1"; ACCEPTANCE_REPORT_DIR="$root"; artifacts="$root"; mode=example
compose() { printf 'mock %s\\n' "$*"; }
probe() {\n''' + probe + '\n}\n' + '\n'.join(commands[:2]) + '\nprobe restart\n' + '\n'.join(commands[2:]) + '\nprobe restore\n'
        result = subprocess.run(["bash", "-c", script, "phase-test", str(self.root)],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        restart = (self.root / "restart.log").read_text()
        restore = (self.root / "restore.log").read_text()
        drain = (self.root / "crash-example-pds-drain.log").read_text()
        for marker in ["restart entryway", "up -d --wait entryway", "postgresql-profile.mjs restart"]:
            self.assertIn(marker, restart)
        for marker in ["stop entryway", "pg_dump", "force-recreate", "postgresql-profile.mjs restore"]:
            self.assertIn(marker, restore)
        for marker in ["stop --timeout 10 pds1", "start pds1"]:
            self.assertIn(marker, drain)

    def test_unknown_flag_diagnostic_redacts_payload(self):
        source = Path(__file__).resolve().parents[2]
        result = subprocess.run(["python3", str(source / "scripts/ci-summary.py")],
                                input="unknown flag: --secret-token OTP 123456\n",
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout, "code=CLI_USAGE_ERROR context=Command rejected an unsupported flag; inspect the private phase log\n")
        self.assertNotIn("secret-token", result.stdout)
        self.assertNotIn("123456", result.stdout)

    def test_pretest_docker_failure_keeps_phase_and_exit(self):
        source = Path(__file__).resolve().parents[2]
        shutil.copy(source / "tests/local.sh", self.root / "tests/local.sh")
        result = subprocess.run(["bash", str(self.root / "tests/local.sh"), "browser"],
                                env={**self.env, "SANDBOX_CHECKOUT": str(self.checkout),
                                     "ACCEPTANCE_REPORT_DIR": str(self.root / "reports"),
                                     "ENDPOINT": "unix:///wrong.sock"},
                                capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("phase=browser status=started", result.stdout)
        self.assertIn("phase=browser status=finished exit=1", result.stdout)

    def test_nested_controller_is_not_filtered_twice(self):
        source = Path(__file__).resolve().parents[2]
        text = (source / "tests/support/run-resilience-profile.sh").read_text()
        self.assertIn('|| "$label" == exercise', text)
        self.assertIn('profile=%s phase=%s status=finished exit=%s', text)
        run_function = text.split('run() {', 1)[1].split('\ncleanup()', 1)[0]
        result = subprocess.run(['bash', '-c',
                                 'set -o pipefail; profile=sqlite-single-node; '
                                 'ACCEPTANCE_REPORT_DIR="$1"; PROFILE_EXERCISE_TRIGGER_MS=$(date +%s%3N); '
                                 'run() {' + run_function + '\n'
                                 'run exercise bash -c "echo phase=journey status=started; exit 7"',
                                 'nested-test', str(self.root)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 7)
        self.assertIn('phase=journey status=started', result.stdout)
        self.assertIn('phase=exercise status=finished exit=7', result.stdout)


if __name__ == "__main__":
    unittest.main()
