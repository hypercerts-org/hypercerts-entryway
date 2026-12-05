"""Contributors: publish test identities and fixed diagnostics, never runtime payloads."""
from pathlib import Path
import os
import re
import sys

# Only repository-declared literal titles may be published. Never echo arbitrary
# reporter lines: assertion values and browser console output can contain secrets.
root = Path(__file__).resolve().parents[1]
# Every source type that node --test or a suite helper executes.
test_sources = (".mjs", ".js", ".cjs", ".ts", ".mts", ".cts")
titles = set()
for directory in (root / "tests", root / "src"):
    for current, directories, files in os.walk(directory):
        directories[:] = [name for name in directories if name not in {".runtime", "artifacts", "node_modules"}]
        for name in files:
            if name.endswith(test_sources):
                path = Path(current) / name
                titles.update(match[1] for match in re.findall(r'\b(?:test|it|describe)\(\s*(["\'])([^\n]*?)\1', path.read_text()))
# A failure that matches no declared title is identified by an existing
# repository test file only, taken from the line or the preceding "test at" line.
file_reference = re.compile(r"(?:^|[\s(])((?:tests|src)/[\w.@+/-]+?)(?::[0-9]+:[0-9]+)?(?=$|[\s):])")
test_location = re.compile(r"^test at (?:file://)?(.+)$")


def repository_file(text):
    for match in file_reference.finditer(text):
        candidate = (root / match[1]).resolve()
        if candidate.is_file() and (candidate.is_relative_to(root / "tests") or candidate.is_relative_to(root / "src")):
            return candidate.relative_to(root).as_posix()
    return None


node_summary = re.compile(r"[#ℹ] (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [0-9]+(?:\.[0-9]+)?")
playwright_summary = re.compile(r"[0-9]+ (?:passed|failed|skipped)(?: \([0-9]+(?:\.[0-9]+)?(?:ms|s)\))?")
diagnostics = {
    "unknown flag:": ("CLI_USAGE_ERROR", "Command rejected an unsupported flag; inspect the private phase log"),
    "Cannot connect to the Docker daemon": ("DOCKER_UNAVAILABLE", "Docker daemon connection failed; check the selected context"),
    "Error response from daemon": ("DOCKER_OPERATION_FAILED", "Docker rejected the operation; inspect the private phase log"),
    "no such service": ("DOCKER_SERVICE_MISSING", "Compose service is missing from the generated configuration"),
    "is not running": ("DOCKER_SERVICE_STOPPED", "Required container is not running"),
    "permission denied": ("PERMISSION_DENIED", "Operation lacks permission; inspect the private phase log"),
    "ERR_ASSERTION": ("ASSERTION_FAILED", "Test assertion failed; values retained only in the private phase log"),
    "TimeoutError": ("TEST_TIMEOUT", "Test exceeded its deadline"),
}
location = None
for line in sys.stdin:
    text = re.sub(r"\x1b\[[0-9;]*m", "", line).strip()
    where = test_location.match(text)
    if where:
        location = repository_file(where[1].replace(str(root) + "/", "")) if "/" in where[1] else None
        continue
    if node_summary.fullmatch(text) or playwright_summary.fullmatch(text):
        print(text, flush=True)
    elif re.match(r"^(?:[✔✖✓✘×]|(?:not )?ok \d+|\d+\))", text):
        failed = re.match(r"^(?:[✖✘×]|not ok|\d+\))", text) is not None
        if failed and re.fullmatch(r"[✖✘×] failing tests:", text):
            continue
        for title in sorted(titles, key=len, reverse=True):
            if title in text:
                print(f"test={title} status={'failed' if failed else 'passed'}", flush=True)
                break
        else:
            if failed:
                identity = repository_file(text) or location
                print(f"test={identity} status=failed" if identity else "status=failed identity=unlisted", flush=True)
        location = None
    else:
        for marker, (code, context) in diagnostics.items():
            if marker in text:
                print(f"code={code} context={context}", flush=True)
                break
