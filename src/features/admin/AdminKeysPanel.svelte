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
    /** As `newKey`, for a key that was made for a `did:key`. */
    newDelegations: string | null;
    /** Every method that takes a key, with its command. */
    methods: readonly (readonly [method: string, command: string])[];
    /** Whether this Entryway can make a key for a `did:key`. */
    canDelegate: boolean;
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
    newDelegations,
    methods,
    canDelegate,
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

  {#if newDelegations}
    <div class="admin-banner admin-banner-info" data-testid="admin-key-created">
      <div>
        <label for="admin-key-delegations">
          <strong>The new delegations</strong>
        </label>
        <p>
          Copy them now; they are not shown again. Give them to the holder of
          the delegate key, who signs each request with it.
        </p>
        <Input
          id="admin-key-delegations"
          type="text"
          value={newDelegations}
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
            <TableCell>
              {key.label}<br /><code>{key.id}</code>
              {#if key.audienceDid}
                <br />for <code>{key.audienceDid}</code>
              {/if}
            </TableCell>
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
        <option value="">Only the methods that I choose below</option>
      </Select>
      <details data-testid="admin-key-methods">
        <summary>Choose single methods</summary>
        <fieldset aria-describedby="admin-key-methods-hint">
          <legend>Methods that the key can call</legend>
          <p class="muted" id="admin-key-methods-hint">
            Choose 1 to 20, and “Only the methods that I choose below” above.
            Such a key gets no further method in a later release.
          </p>
          {#each methods as [method, command] (command)}
            <div class="admin-checkbox-row">
              <input
                type="checkbox"
                id={`admin-key-method-${method}`}
                name="capabilities"
                value={command}
              />
              <label for={`admin-key-method-${method}`}>
                <code>{method}</code>
              </label>
            </div>
          {/each}
        </fieldset>
      </details>
      <p>
        <strong>Reading covers the full content of this PDS:</strong> every repository,
        blob and Space, also of accounts that are taken down or deactivated. “Read
        accounts” and “All of these” include it.
      </p>
      <p class="muted">
        A later release can add methods to each of these choices but the last,
        also for a key that you create now.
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
      {#if canDelegate}
        <label for="admin-key-audience">Delegate key (did:key), optional</label>
        <Input
          id="admin-key-audience"
          name="audienceDid"
          type="text"
          autocomplete="off"
          spellcheck={false}
          aria-describedby="admin-key-audience-hint"
        />
        <p class="muted" id="admin-key-audience-hint">
          For a tool that signs its requests (UCAN 1.0). There is no secret
          then: only the holder of this key, and whom the holder delegates to,
          can use what you create. Leave it empty for a key that works as a
          password.
        </p>
      {/if}
      <div class="admin-form-actions">
        <Button type="submit">Create key</Button>
      </div>
    </form>
  {/if}
</section>
