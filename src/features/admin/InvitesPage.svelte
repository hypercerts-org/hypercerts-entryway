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
  import type { AdminInviteCode } from "./types.js";

  interface Props {
    csrf: string;
    /** A PDS operator works with the codes for single PDSes only. */
    role: AdminScope["role"];
    /** False in a process that does not serve accounts, such as one that
     * started before the activation. */
    available: boolean;
    isActivated: boolean;
    /** Whether a new account needs a code. */
    required: boolean;
    /** The host whose codes are listed, or empty for all codes. */
    filter: string;
    hostIds: string[];
    bindableHostIds: string[];
    codes: AdminInviteCode[];
    nextHref: string | null;
  }

  let {
    csrf,
    role,
    available,
    isActivated,
    required,
    filter,
    hostIds,
    bindableHostIds,
    codes,
    nextHref,
  }: Props = $props();

  const isOperator = $derived(role === "pds-operator");

  function formatTime(iso: string): string {
    return `${iso.replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

{#if !available}
  <section class="admin-card" data-testid="invites-unavailable">
    <p class="muted">
      {#if isActivated}
        The authority is activated, but this Entryway process started before
        that. Restart Entryway to manage invite codes.
      {:else}
        Invite codes are available once the authority is activated and Entryway
        is restarted.
      {/if}
    </p>
  </section>
{:else}
  <section class="admin-card" aria-labelledby="invites-create-heading">
    <h2 id="invites-create-heading">Create codes</h2>
    <p data-testid="invites-required">
      {#if required}
        A new account needs an invite code here.
      {:else}
        A new account does not need an invite code here, but a code that is
        entered must be valid. A browser sign-up whose handle is assigned (<code>
          random
        </code> handle mode) then does not ask for a code, so its account goes to
        the default PDS. A sign-up through XRPC takes a code in every mode.
      {/if}
    </p>
    <p class="muted">
      A code for one PDS puts the new account on that PDS and is refused for any
      other. This holds whether or not codes are required. It does not make a
      PDS accept accounts: while that PDS is disabled, draining or unhealthy,
      the sign-up is refused.
    </p>
    {#if isOperator && bindableHostIds.length === 0}
      <p class="muted" data-testid="invites-no-bindable-pds">
        None of your PDSes can currently accept invite codes.
      </p>
    {:else}
      <form
        method="post"
        action="/admin/invites/create"
        class="admin-form"
        data-testid="invites-create"
      >
        <input type="hidden" name="csrf" value={csrf} />
        <label for="invites-host">PDS</label>
        <Select id="invites-host" name="hostId">
          {#if !isOperator}
            <option value="" selected={!bindableHostIds.includes(filter)}>
              Any PDS
            </option>
          {/if}
          {#each bindableHostIds as hostId (hostId)}
            <option value={hostId} selected={hostId === filter}>
              {hostId}
            </option>
          {/each}
        </Select>
        <label for="invites-count">Number of codes (1 to 100)</label>
        <Input
          id="invites-count"
          name="codeCount"
          type="number"
          min={1}
          max={100}
          value="1"
          required
        />
        <label for="invites-uses">Uses per code (1 to 1000)</label>
        <Input
          id="invites-uses"
          name="useCount"
          type="number"
          min={1}
          max={1000}
          value="1"
          required
        />
        <label for="invites-account">
          For the account with this DID (optional)
        </label>
        <Input
          id="invites-account"
          name="forAccount"
          type="text"
          placeholder="did:plc:…"
          autocomplete="off"
        />
        <p class="muted">
          The account can list its codes and give them away. For a code for one
          PDS, the account must be on that PDS.
        </p>
        <div class="admin-form-actions">
          <Button type="submit">Create codes</Button>
        </div>
      </form>
    {/if}
  </section>

  <section class="admin-card" aria-labelledby="invites-heading">
    <h2 id="invites-heading">Invite codes</h2>
    <form
      method="get"
      action="/admin/invites"
      class="admin-form"
      data-testid="invites-filter"
    >
      <label for="invites-filter-host">Show the codes for</label>
      <Select id="invites-filter-host" name="hostId">
        <option value="" selected={!filter}>
          {isOperator ? "All your PDSes" : "Every PDS, and any PDS"}
        </option>
        {#each hostIds as hostId (hostId)}
          <option value={hostId} selected={hostId === filter}>
            {hostId} only
          </option>
        {/each}
      </Select>
      <div class="admin-form-actions">
        <Button type="submit">Show</Button>
      </div>
    </form>
    {#if codes.length === 0}
      <p class="muted" data-testid="invites-empty">No codes.</p>
    {:else}
      <Table caption="Invite codes, newest first" data-testid="invites-table">
        <TableHeader>
          <TableRow>
            <TableHead>Code</TableHead>
            <TableHead>PDS</TableHead>
            <TableHead>For account</TableHead>
            <TableHead>Used</TableHead>
            <TableHead>Created</TableHead>
            <TableHead>State</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {#each codes as invite (invite.code)}
            <TableRow data-testid={`invite-row-${invite.code}`}>
              <TableCell><code>{invite.code}</code></TableCell>
              <TableCell>{invite.hostId ?? "Any"}</TableCell>
              <TableCell>
                {#if invite.forAccount === "admin"}
                  None
                {:else}
                  <code>{invite.forAccount}</code>
                {/if}
              </TableCell>
              <TableCell>
                {invite.available - invite.remaining} of {invite.available}
                {#if invite.uses.length > 0}
                  <details>
                    <summary>Accounts</summary>
                    <ul>
                      {#each invite.uses as { usedBy }, index (index)}
                        <li>
                          {#if isOperator}
                            <!-- The account can have moved to another PDS. -->
                            <code>{usedBy}</code>
                          {:else}
                            <a
                              href={`/admin/accounts/${encodeURIComponent(usedBy)}`}
                            >
                              <code>{usedBy}</code>
                            </a>
                          {/if}
                        </li>
                      {/each}
                    </ul>
                  </details>
                {/if}
              </TableCell>
              <TableCell>
                {formatTime(invite.createdAt)}
                {#if invite.createdByDid}
                  <br />by <code>{invite.createdByDid}</code>
                {/if}
                {#if invite.createdByKeyId}
                  <br />with the admin key <code>{invite.createdByKeyId}</code>
                {/if}
              </TableCell>
              <TableCell>
                {#if invite.disabled}
                  <span class="admin-badge admin-badge-error">disabled</span>
                {:else if invite.uses.length >= invite.available}
                  <span class="admin-badge admin-badge-neutral">used up</span>
                {:else}
                  <form method="post" action="/admin/invites/disable">
                    <input type="hidden" name="csrf" value={csrf} />
                    <input type="hidden" name="code" value={invite.code} />
                    <Button type="submit">Disable</Button>
                  </form>
                {/if}
              </TableCell>
            </TableRow>
          {/each}
        </TableBody>
      </Table>
      {#if nextHref}
        <p><a href={nextHref} data-testid="invites-next">Next page</a></p>
      {/if}
    {/if}
  </section>
{/if}
