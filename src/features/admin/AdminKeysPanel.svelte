<script lang="ts">
  import {
    Button,
    Input,
    Select,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from "@hypercerts-org/ui-svelte";
  import type { AdminScope } from "../../database/admin-store.port.js";
  import type { KeyPreset } from "../../http/admin-gateway-commands.js";
  import type { AdminKeyView } from "./types.js";

  interface Props {
    csrf: string;
    hostId: string;
    role: AdminScope["role"];
    keys: AdminKeyView[];
    now: number;
    /** Set only in the answer to the request that created the key. */
    newKey: string | null;
    /** False for a PDS that serves no account, or none any more. */
    canCreate: boolean;
    maxLabel: number;
    /** The days that the expiry can be set to. */
    firstDay: string;
    lastDay: string;
  }

  let {
    csrf,
    hostId,
    role,
    keys,
    now,
    newKey,
    canCreate,
    maxLabel,
    firstDay,
    lastDay,
  }: Props = $props();

  const base = $derived(`/admin/pds/${encodeURIComponent(hostId)}/keys`);

  const presets: Record<KeyPreset, string> = {
    read: "Read accounts with their emails and invite codes, and all repositories, blobs and Spaces",
    moderation:
      "Take down accounts, records and blobs; deactivate and reactivate accounts",
    "account-write":
      "Change emails, passwords and handles, end sessions, send mail and delete accounts. Accounts with a role in this console keep their email and password and are not deleted",
    invite: "Create, list and disable invite codes",
    full: "All of these, and all that later releases add",
  };

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

<section
  class="admin-card"
  aria-labelledby="admin-keys-heading"
  data-testid="admin-keys"
>
  <h2 id="admin-keys-heading">Admin keys</h2>
  <p class="muted">
    A script or an admin tool can use a key instead of the shared password. A
    key works for the accounts on this PDS only. The tool must call Entryway and
    not the PDS, with the user name <code>admin</code> and the key as the password.
  </p>

  {#if newKey}
    <div class="admin-banner admin-banner-info" data-testid="admin-key-created">
      <div>
        <label for="admin-key-new"><strong>The new key</strong></label>
        <p>Copy it now; it is not shown again.</p>
        <Input
          id="admin-key-new"
          type="text"
          value={newKey}
          readonly
          autocomplete="off"
          spellcheck={false}
        />
      </div>
    </div>
  {/if}

  {#if keys.length === 0}
    <p class="muted" data-testid="admin-keys-empty">No keys.</p>
  {:else}
    <Table caption="Admin keys, newest first" data-testid="admin-keys-table">
      <TableHeader>
        <TableRow>
          <TableHead>Label</TableHead>
          <TableHead>Capabilities</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Expires</TableHead>
          <TableHead>Last used</TableHead>
          <TableHead>State</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each keys as key (key.id)}
          <TableRow data-testid={`admin-key-${key.id}`}>
            <TableCell>{key.label}<br /><code>{key.id}</code></TableCell>
            <TableCell>
              {#each key.capabilities as command (command)}
                <code>{command}</code><br />
              {/each}
            </TableCell>
            <TableCell>
              {formatTime(key.createdAt)}
              {#if key.createdByDid}
                <br />by <code>{key.createdByDid}</code>
              {:else if role === "fleet-admin"}
                <br />by the shared password
              {/if}
            </TableCell>
            <TableCell>{formatTime(key.expiresAt)}</TableCell>
            <TableCell>
              {key.lastUsedAt === null ? "Never" : formatTime(key.lastUsedAt)}
            </TableCell>
            <TableCell>
              {#if key.revokedAt !== null}
                <span class="admin-badge admin-badge-error">revoked</span>
                {formatTime(key.revokedAt)}
              {:else if key.expiresAt <= now}
                <span class="admin-badge admin-badge-neutral">expired</span>
              {:else}
                <form method="post" action={`${base}/revoke`}>
                  <input type="hidden" name="csrf" value={csrf} />
                  <input type="hidden" name="keyId" value={key.id} />
                  <Button type="submit" aria-label={`Revoke ${key.label}`}>
                    Revoke
                  </Button>
                </form>
              {/if}
            </TableCell>
          </TableRow>
        {/each}
      </TableBody>
    </Table>
  {/if}

  {#if canCreate}
    <h3>Create a key</h3>
    <p class="muted">
      {#if role === "pds-operator"}
        The key ends when you lose this PDS, or leave the group that gives it to
        you.
      {:else}
        The key ends when you are no longer a fleet administrator.
      {/if}
      Revoke it here at any time.
    </p>
    <form
      method="post"
      action={`${base}/create`}
      class="admin-form"
      data-testid="admin-key-create"
    >
      <input type="hidden" name="csrf" value={csrf} />
      <label for="admin-key-label">Label</label>
      <Input
        id="admin-key-label"
        name="label"
        type="text"
        maxlength={maxLabel}
        required
        autocomplete="off"
      />
      <label for="admin-key-preset">What the key can do</label>
      <Select id="admin-key-preset" name="preset">
        {#each Object.entries(presets) as [preset, text] (preset)}
          <option value={preset}>{text}</option>
        {/each}
      </Select>
      <p>
        <strong>Reading covers the full content of this PDS:</strong> every repository,
        blob and Space, also of accounts that are taken down or deactivated. The first
        and the last choice include it.
      </p>
      <p class="muted">
        A later release can add methods to every choice, also for a key that you
        create now.
      </p>
      <label for="admin-key-expires">Expires on this day, at 00:00 UTC</label>
      <Input
        id="admin-key-expires"
        name="expiresOn"
        type="date"
        min={firstDay}
        max={lastDay}
        required
      />
      <div class="admin-form-actions">
        <Button type="submit">Create key</Button>
      </div>
    </form>
  {/if}
</section>
