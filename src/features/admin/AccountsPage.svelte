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
  import type { AccountAttention, AdminAccountListItem } from "./types.js";

  interface Props {
    filters: {
      q: string;
      hostId: string;
      status: string;
      attention: string;
      emailConfirmed: string;
    };
    hostIds: string[];
    statuses: readonly string[];
    attentionKinds: readonly AccountAttention[];
    accounts: AdminAccountListItem[];
    nextHref: string | null;
    /** Why the filters were refused; no accounts are listed then. */
    error: string | null;
  }

  let {
    filters,
    hostIds,
    statuses,
    attentionKinds,
    accounts,
    nextHref,
    error,
  }: Props = $props();

  const attentionLabels: Record<AccountAttention, string> = {
    takenDown: "Taken down",
    takedownPending: "Takedown not confirmed by the PDS",
    departureHold: "Departure hold",
    transfer: "Move in progress",
    arrival: "Arrival in progress",
    operation: "Operation unfinished",
  };
  const blocking: readonly AccountAttention[] = ["takenDown", "departureHold"];
</script>

<section class="admin-card" aria-labelledby="accounts-filter-heading">
  <h2 id="accounts-filter-heading">Find accounts</h2>
  <form
    method="get"
    action="/admin/accounts"
    class="admin-form"
    data-testid="accounts-filter"
  >
    <label for="accounts-query">
      DID, email address or handle, or the start of one
    </label>
    <Input
      id="accounts-query"
      name="q"
      type="text"
      value={filters.q}
      maxlength={320}
      placeholder="alice.example.com"
    />
    <label for="accounts-host">PDS</label>
    <Select id="accounts-host" name="hostId">
      <option value="" selected={!filters.hostId}>Any</option>
      {#each hostIds as hostId (hostId)}
        <option value={hostId} selected={hostId === filters.hostId}>
          {hostId}
        </option>
      {/each}
    </Select>
    <label for="accounts-status">Status</label>
    <Select id="accounts-status" name="status">
      <option value="" selected={!filters.status}>Any</option>
      {#each statuses as status (status)}
        <option value={status} selected={status === filters.status}>
          {status}
        </option>
      {/each}
    </Select>
    <label for="accounts-email">Email</label>
    <Select id="accounts-email" name="emailConfirmed">
      <option value="" selected={!filters.emailConfirmed}>Any</option>
      <option value="true" selected={filters.emailConfirmed === "true"}>
        Confirmed
      </option>
      <option value="false" selected={filters.emailConfirmed === "false"}>
        Unconfirmed
      </option>
    </Select>
    <label for="accounts-attention">Needs attention</label>
    <Select id="accounts-attention" name="attention">
      <option value="" selected={!filters.attention}>Any</option>
      {#each attentionKinds as kind (kind)}
        <option value={kind} selected={kind === filters.attention}>
          {attentionLabels[kind]}
        </option>
      {/each}
    </Select>
    <div class="admin-form-actions">
      <Button type="submit">Search</Button>
      <a href="/admin/accounts">Clear</a>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="accounts-heading">
  <h2 id="accounts-heading">Accounts</h2>
  {#if error}
    <p role="alert" data-testid="accounts-error">{error}</p>
  {:else if accounts.length === 0}
    <p class="muted" data-testid="accounts-empty">No accounts match.</p>
  {:else}
    <Table caption="Accounts" data-testid="accounts-table">
      <TableHeader>
        <TableRow>
          <TableHead>Handle</TableHead>
          <TableHead>DID</TableHead>
          <TableHead>Email</TableHead>
          <TableHead>PDS</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Attention</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each accounts as account (account.did)}
          <TableRow data-testid={`account-row-${account.did}`}>
            <TableCell>
              <a href={`/admin/accounts/${encodeURIComponent(account.did)}`}>
                {account.handle}
              </a>
            </TableCell>
            <TableCell><code>{account.did}</code></TableCell>
            <TableCell>
              {account.email}
              {#if !account.emailConfirmed}
                <span class="admin-badge admin-badge-warn">unconfirmed</span>
              {/if}
            </TableCell>
            <TableCell>
              <a href={`/admin/pds/${encodeURIComponent(account.hostId)}`}>
                {account.hostId}
              </a>
            </TableCell>
            <TableCell>
              <span class="admin-badge admin-badge-neutral">
                {account.status}
              </span>
            </TableCell>
            <TableCell>
              {#each account.attention as state, index (state)}
                {index > 0 ? " " : ""}<span
                  class={`admin-badge admin-badge-${blocking.includes(state) ? "error" : "warn"}`}
                >
                  {attentionLabels[state]}
                </span>
              {/each}
            </TableCell>
          </TableRow>
        {/each}
      </TableBody>
    </Table>
    {#if nextHref}
      <p><a href={nextHref} data-testid="accounts-next">Next page</a></p>
    {/if}
  {/if}
</section>
