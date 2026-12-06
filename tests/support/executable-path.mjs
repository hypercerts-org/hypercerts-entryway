// Test-only: accept only an absolute path to an existing executable file,
// supplied by the launcher. Never searches PATH.
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

export function requireExecutable(path) {
  if (typeof path !== "string" || !isAbsolute(path))
    throw new Error("Executable path rejected");
  accessSync(path, constants.X_OK);
  if (!statSync(path).isFile()) throw new Error("Executable path rejected");
  return path;
}
