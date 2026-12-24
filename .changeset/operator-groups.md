---
"hypercerts-entryway": minor
---

Administrators can define operator groups on the new **Operator Groups** page (`/admin/operators`). A group has members, added by handle or DID, and the PDSes granted to it. Its members can sign in to the console and manage the accounts on those PDSes.

Scripts can do the same with nine new methods under `org.hypercerts.entryway.admin.*`: `listOperatorGroups`, `getOperatorGroup`, `createOperatorGroup`, `updateOperatorGroup`, `deleteOperatorGroup`, `addOperatorGroupMember`, `removeOperatorGroupMember`, `grantOperatorGroupPds` and `revokeOperatorGroupPds`.

**This release is a coordinated cutover**, also where another note says that nodes can be upgraded one at a time. It adds three tables, `operator_groups`, `operator_group_members` and `operator_group_pds_grants`, and a node of the previous release refuses the migrated database. Back up the database and follow [Upgrade several nodes](https://github.com/hypercerts-org/hypercerts-entryway/blob/main/docs/deployment.md#upgrade-several-nodes). Existing data is unchanged.
