# Host drain and retirement

Commands: `./tests/local.sh fresh-group registry-drain`,
`./tests/local.sh fresh-group registry-drain-cancel`, and
`./tests/local.sh incoming-staged-drain`. Local and release acceptance; the
per-PR `registry` job does not run them.

**Prerequisite:** a disposable project that `fresh-group` or the staged drain
target creates for the run (leave `SANDBOX_PROJECT` unset); both hosts `pds1`
and `pds2` enabled and healthy. Retirement and cancellation are final, so each
target runs alone in its own group; `registry-drain` and `registry-drain-cancel`
also refuse any project without that run's private ownership record.

The controller (`registry-admin`) drives the hosts through the admin XRPC
interface (`/xrpc/org.hypercerts.entryway.admin.*`) between browser phases; a
phase only reads public pages and XRPC. The worker moves one account per
30-second pass on each node, so each stock drain target uses six accounts and
every timed step is taken relative to a sample read at the right moment.

## `registry-drain`

1. `accounts`: six accounts on `pds1`, each with a record and a blob; one on
   `pds2`. The phase saves that account's repository revision and the PLC log
   length and head of every account.
2. Start the drain of `pds1` to `pds2`. Status shows the run with six items.
   `started`: a signup that names `pds1` is refused and creates nothing. `retire`
   is refused with `PdsRetirementBlocked`.
3. When the first account is complete, `retire` is refused again and the run is
   read as still active. Read the run id and the complete count, restart every
   Entryway node, and require the same run with items still open at the
   restart; all six accounts then complete with no further command. The
   controller times one `drain-status` and one `show` and prints both with the
   item count.
4. `moved`: each moved account signs in by email code, its record and blob are
   served by `pds2`, its PLC document names `pds2`, and its PLC log is exactly
   one operation longer with the earlier head intact. The account that was on
   `pds2` has the saved revision and PLC log.
5. Retirement status shows the retained copies and blocked references; `retire`
   is refused. Release the retention, status then shows mapped references, and
   `retire` succeeds with the host `retired`.
6. `guarded`: a new signup lands on `pds2` and the moved accounts still sign in.

## `registry-drain-cancel`

1. `cancel-accounts`: six accounts on `pds1`. Start the drain. When the first
   account is complete, stop `pds1`. Status shows the source unreadable. Over
   two worker intervals no item leaves `pending` (moves already admitted may
   finish or fail). Start `pds1`; every item ends complete with no command.
   `drained`: every account is on `pds2`. `enable` succeeds.
2. `second-accounts`: six more accounts on `pds1`. Start a drain. `enable` is
   refused with `PdsDrainConflict` while the run is active. Right after the
   first account is complete, cancel; at least one item must be cancelled.
   Items still finishing end complete or cancelled.
3. `cancelled`: every account is on exactly one host, the moved ones on `pds2`,
   and each signs in. `enable` succeeds. `reenabled`: a new signup lands on
   `pds1`.
4. Drain again. `restarted`: every account of the batch, and the new one, is on
   `pds2`.

The exit trap of `registry-drain-cancel` starts `pds1`, cancels a run left active
and enables the host, then removes the private state directory. No password,
token or email code appears in the log.

## `incoming-staged-drain`

Runs on the pinned staged capability build (`ENTRYWAY_LATE_CUTOVER=1`), alone in
its own disposable `fresh-group` project:

1. Switch `pds1` to `staged` mode (`activeRevision=2`, `staged=true`).
2. `setup`: create one ordinary active account (with a record and blob) on
   `pds1`, then prepare and claim a staged incoming arrival on `pds1` and import
   its repository without submitting the PLC cutover, leaving a deactivated
   destination account with an unfinished transfer.
3. Start draining `pds1` to `pds2` (`items=2`). `draining`: confirm an explicit
   signup for `pds1` fails with `PdsLifecycleIneligible` and creates nothing,
   while an implicit signup lands on `pds2`.
4. Wait until the active account moves to `pds2` (`complete=1`, `admitted=1`).
   Confirm retirement status reports `claimedArrivals=1`, `provisioning=1`,
   `active=0`, `retainedSources=1`, and `references=blocked`, and confirm
   `retire` fails with `PdsRetirementBlocked`.
5. Cancel the drain run (`state=cancelled`, `complete=1`, `cancelled=1`,
   `finishing=0`) so `pds1` stays `draining`, confirm `retire` is still refused,
   and restart Entryway.
6. `recover`: confirm the drained active account is served by `pds2`, then
   finish the staged arrival's pinned recovery path (session refresh, PLC
   cutover, and activation) while `pds1` remains `draining`.
7. Confirm `pds1` remains `draining` with `active=1`, `claimedArrivals=0`,
   `retainedSources=1`, and `references=blocked`, and confirm `retire` remains
   refused with `PdsRetirementBlocked`.
