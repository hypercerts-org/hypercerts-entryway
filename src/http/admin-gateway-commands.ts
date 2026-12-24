/** The command, in the terms of UCAN 1.0, that each method needs. A method that
 * is not here takes no delegated key. */
const COMMANDS = {
  "com.atproto.admin.updateSubjectStatus":
    "/atproto/admin/moderation/update-subject-status",
  "com.atproto.admin.getSubjectStatus":
    "/atproto/admin/read/get-subject-status",
  "com.atproto.admin.getAccountInfo": "/atproto/admin/read/get-account-info",
  "com.atproto.admin.getAccountInfos": "/atproto/admin/read/get-account-infos",
  "com.atproto.admin.searchAccounts": "/atproto/admin/read/search-accounts",
  "com.atproto.sync.getRepo": "/atproto/admin/read/sync/get-repo",
  "com.atproto.sync.getBlob": "/atproto/admin/read/sync/get-blob",
  "com.atproto.sync.getBlocks": "/atproto/admin/read/sync/get-blocks",
  "com.atproto.sync.getLatestCommit":
    "/atproto/admin/read/sync/get-latest-commit",
  "com.atproto.sync.getRecord": "/atproto/admin/read/sync/get-record",
  "com.atproto.sync.listBlobs": "/atproto/admin/read/sync/list-blobs",
  "com.atproto.sync.getCheckout": "/atproto/admin/read/sync/get-checkout",
  "com.atproto.sync.getHead": "/atproto/admin/read/sync/get-head",
  "com.atproto.space.getRepo": "/atproto/admin/read/space/get-repo",
  "com.atproto.space.getBlob": "/atproto/admin/read/space/get-blob",
  "com.atproto.space.getLatestCommit":
    "/atproto/admin/read/space/get-latest-commit",
  "com.atproto.space.getRecord": "/atproto/admin/read/space/get-record",
  "com.atproto.space.listBlobs": "/atproto/admin/read/space/list-blobs",
  "com.atproto.space.listRecords": "/atproto/admin/read/space/list-records",
  "com.atproto.space.listRepoOps": "/atproto/admin/read/space/list-repo-ops",
  "com.atproto.admin.updateAccountEmail":
    "/atproto/admin/account/write/update-account-email",
  "com.atproto.admin.updateAccountPassword":
    "/atproto/admin/account/write/update-account-password",
  "com.atproto.admin.sendEmail": "/atproto/admin/account/write/send-email",
  "com.atproto.admin.deleteAccount":
    "/atproto/admin/account/write/delete-account",
  "com.atproto.admin.updateAccountHandle":
    "/atproto/admin/account/write/update-account-handle",
  "org.hypercerts.entryway.admin.revokeAccountSessions":
    "/atproto/admin/account/write/revoke-account-sessions",
  "com.atproto.server.createInviteCode":
    "/atproto/admin/invite/create-invite-code",
  "com.atproto.server.createInviteCodes":
    "/atproto/admin/invite/create-invite-codes",
  "com.atproto.admin.getInviteCodes": "/atproto/admin/invite/get-invite-codes",
  "com.atproto.admin.disableInviteCodes":
    "/atproto/admin/invite/disable-invite-codes",
  "com.atproto.admin.disableAccountInvites":
    "/atproto/admin/invite/disable-account-invites",
  "com.atproto.admin.enableAccountInvites":
    "/atproto/admin/invite/enable-account-invites",
} as const;

export type GatewayMethod = keyof typeof COMMANDS;

export const isGatewayMethod = (nsid: string): nsid is GatewayMethod =>
  Object.hasOwn(COMMANDS, nsid);

export const commandOf = (nsid: GatewayMethod): string => COMMANDS[nsid];

/** The command of every method that takes a key. */
export const GATEWAY_COMMANDS: readonly string[] = Object.values(COMMANDS);

/** Every method that takes a key, with its command. */
export const GATEWAY_METHODS: readonly (readonly [
  method: string,
  command: string,
])[] = Object.entries(COMMANDS);

/** What a key can be created with by name. */
export const KEY_PRESETS = {
  full: ["/atproto/admin"],
  read: ["/atproto/admin/read"],
  "account-write": ["/atproto/admin/account/write"],
  moderation: [
    "/atproto/admin/moderation",
    "/atproto/admin/read/get-subject-status",
  ],
  invite: ["/atproto/admin/invite"],
} as const satisfies Record<string, readonly string[]>;

export type KeyPreset = keyof typeof KEY_PRESETS;

export const isKeyPreset = (name: string): name is KeyPreset =>
  Object.hasOwn(KEY_PRESETS, name);

/** A command covers itself and those below it, by whole segments. */
export const covers = (granted: readonly string[], needed: string): boolean =>
  granted.some(
    (command) => needed === command || needed.startsWith(`${command}/`),
  );

/** Whether a key can be created with this command: one that covers a method and
 * nothing beside the administrator methods. */
export const isGrantable = (command: string): boolean =>
  covers(KEY_PRESETS.full, command) &&
  GATEWAY_COMMANDS.some((needed) => covers([command], needed));
