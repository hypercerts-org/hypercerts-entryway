# Host drain and retirement

Commands: `./tests/local.sh fresh-group registry-drain` and
`./tests/local.sh fresh-group registry-drain-cancel`. Local and release
acceptance; the per-PR `registry` job does not run them.

**Prerequisite:** a disposable project that `fresh-group` creates for the run
(leave `SANDBOX_PROJECT` unset); both hosts `pds1` and `pds2` enabled and
healthy. Retirement and cancellation are final, so the targets refuse any other
project and each runs alone in its own group. The controller (`registry-admin`)
drives the hosts with the operator CLI between browser phases; a phase only
reads public pages and XRPC.

## `registry-drain`

1. `accounts`: three accounts on `pds1`, each with a record and a blob; one on
   `pds2`. The phase saves that account's repository revision and the PLC log
   length and head of every account.
2. Start the drain of `pds1` to `pds2`. Status shows the run with three items.
   `started`: a signup that names `pds1` is refused and creates nothing. `retire`
   is refused with `PdsRetirementBlocked`.
3. When the first account is complete, restart every Entryway node. Status
   still shows the run, and `retire` is still refused. The remaining accounts
   complete with no further command. The controller then times one
   `drain-status` and one `show` and prints both with the item count.
4. `moved`: each moved account signs in by email code, its record and blob are
   served by `pds2`, its PLC document names `pds2`, and its PLC log is exactly
   one operation longer with the earlier head intact. The account that was on
   `pds2` has the saved revision and PLC log.
5. Retirement status shows the retained copies and blocked references; `retire`
   is refused. Release the retention, status then shows mapped references, and
   `retire` succeeds with the host `retired`.
6. `guarded`: a new signup lands on `pds2` and the moved accounts still sign in.

## `registry-drain-cancel`

1. `cancel-accounts`: three accounts on `pds1`.
2. Start the drain. When the first account is complete, stop `pds1`. Status shows
   the source unreadable. For two worker intervals the run does not change: no
   item is admitted. `source-down`: the waiting accounts are still on `pds1`
   and `pds2` holds no repository for them. Start `pds1`; the run continues
   with no command until a second account is complete.
3. `enable` is refused with `PdsDrainConflict` while the run is active. Cancel
   the run. `cancelled`: every account is on exactly one host, the moved ones
   on `pds2`, and each signs in. Status shows the run cancelled. `enable`
   succeeds. `reenabled`: a new signup lands on `pds1`.
4. Drain again (`drain` first, then a new run). `restarted`: every account,
   including the new one, is on `pds2`.

The exit trap of `registry-drain-cancel` starts `pds1`, cancels a run left active
and enables the host, then removes the private state directory. No password,
token or email code appears in the log.
