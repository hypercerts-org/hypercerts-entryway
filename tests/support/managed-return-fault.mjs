// Test-only PLC acknowledgement cut. The delegate remains the sole sender.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  closeSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { cidForCbor } from "@atproto/common";

export function createLazyManagedReturnFault({ delegate, configPath }) {
  assert.equal(typeof delegate, "function");
  assert.ok(isAbsolute(configPath));
  let fault;
  let closed = false;
  return {
    async wrapper(...args) {
      if (closed) return delegate.apply(this, args);
      if (!fault) {
        let text;
        try {
          text = readFileSync(configPath, "utf8");
        } catch (error) {
          if (error.code === "ENOENT") return delegate.apply(this, args);
          throw error;
        }
        fault = createManagedReturnFault({ ...JSON.parse(text), delegate });
      }
      return fault.wrapper.apply(this, args);
    },
    close() {
      closed = true;
      fault?.close();
    },
  };
}

export function createManagedReturnFault({
  delegate,
  directory,
  origin,
  did,
  predecessor,
  signingKey,
  endpoint,
  holdMs,
}) {
  assert.equal(typeof delegate, "function");
  assert.ok(isAbsolute(directory));
  const stat = lstatSync(directory);
  assert.ok(
    stat.isDirectory() &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o077) === 0,
    "FaultDirectoryNotPrivate",
  );
  assert.equal(new URL(origin).origin, origin);
  assert.equal(new URL(endpoint).origin, endpoint);
  assert.match(did, /^did:plc:[a-z2-7]{24}$/);
  assert.ok(typeof predecessor === "string" && predecessor.length > 0);
  assert.ok(
    typeof signingKey === "string" && signingKey.startsWith("did:key:"),
  );
  assert.ok(Number.isInteger(holdMs) && holdMs > 0 && holdMs <= 300000);
  const binding = createHash("sha256")
    .update(JSON.stringify([origin, did, predecessor, signingKey, endpoint]))
    .digest("hex");
  const marker = join(directory, "plc-return-fault.json");
  const counter = join(directory, "plc-return-sends.json");
  const pending = new Set();
  let closed = false;
  let matchedSends = 0;
  const readMarker = () => {
    try {
      const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const saved = JSON.parse(readFileSync(fd, "utf8"));
        assert.equal(saved.binding, binding);
        assert.ok(Number.isSafeInteger(saved.sendCount) && saved.sendCount > 0);
        assert.equal(saved.responseDrained, true);
        assert.equal(typeof saved.operationCid, "string");
        return saved;
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const writeMarker = (saved, destination = marker) => {
    const temporary = join(directory, `.plc-return-${randomUUID()}`);
    try {
      writeFileSync(temporary, JSON.stringify(saved), {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, destination);
    } catch (failure) {
      try {
        unlinkSync(temporary);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT")
          throw new AggregateError(
            [failure, cleanupError],
            "FaultMarkerCleanupFailed",
          );
      }
      throw failure;
    }
  };
  const saved = readMarker();
  matchedSends = saved?.sendCount ?? 0;
  const readCounter = () => {
    const fd = openSync(counter, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const value = JSON.parse(readFileSync(fd, "utf8"));
      assert.equal(value.binding, binding);
      assert.ok(Number.isSafeInteger(value.sendCount) && value.sendCount >= 0);
      return value;
    } finally {
      closeSync(fd);
    }
  };
  readCounter();
  const wrapper = async function (...args) {
    const [actualDid, operation] = args;
    let matches = false;
    let scoped = false;
    try {
      scoped = new URL(this.url).origin === origin && actualDid === did;
      matches =
        scoped &&
        operation?.type === "plc_operation" &&
        operation.prev === predecessor &&
        operation.verificationMethods?.atproto === signingKey &&
        operation.services?.atproto_pds?.endpoint === endpoint &&
        typeof operation.sig === "string" &&
        operation.sig.length > 0;
    } catch {
      /* Nonmatching calls remain untouched. */
    }
    if (closed) return delegate.apply(this, args);
    if (scoped) {
      const prior = readCounter();
      writeMarker({ binding, sendCount: prior.sendCount + 1 }, counter);
    }
    if (!matches) return delegate.apply(this, args);
    matchedSends += 1;
    const priorMarker = readMarker();
    if (priorMarker) writeMarker({ ...priorMarker, sendCount: matchedSends });
    const result = await delegate.apply(this, args);
    if (closed) return result;
    const existing = readMarker();
    const operationCid = String(await cidForCbor(operation));
    // Re-read after the asynchronous CID calculation to avoid two successful
    // concurrent calls both claiming the one-shot hold.
    const current = readMarker() ?? existing;
    writeMarker({
      binding,
      sendCount: matchedSends,
      operationCid: current?.operationCid ?? operationCid,
      lastOperationCid: operationCid,
      responseDrained: true,
    });
    if (current) return result;
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer);
        pending.delete(cancel);
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish(new Error("ManagedReturnFaultCancelled"));
      const timer = setTimeout(
        () => finish(new Error("ManagedReturnFaultTimedOut")),
        holdMs,
      );
      pending.add(cancel);
    });
    return result;
  };
  return {
    wrapper,
    close() {
      closed = true;
      for (const cancel of [...pending]) cancel();
    },
  };
}
