<script lang="ts">
  import { Button, Input } from "@hypercerts-org/ui-svelte";

  interface AccountView {
    did: string;
    handle: string;
    hostId: string;
    accountStatus: string;
    applied: boolean;
    ref: string | null;
    confirmed: boolean;
  }

  interface Props {
    csrf: string;
    /** False before registry serving: there are no accounts to look up yet. */
    available: boolean;
    query?: string;
    account?: AccountView | null;
    notFound?: boolean;
  }

  let {
    csrf,
    available,
    query = "",
    account = null,
    notFound = false,
  }: Props = $props();

  // Only these can be taken down; a taken-down one can always be released.
  const canTakeDown = $derived(
    account !== null &&
      !account.applied &&
      ["active", "deactivated"].includes(account.accountStatus),
  );
</script>

{#if !available}
  <section class="admin-card" aria-labelledby="accounts-heading">
    <h2 id="accounts-heading">Accounts</h2>
    <p class="muted" data-testid="accounts-unavailable">
      Accounts are available after the authority is activated.
    </p>
  </section>
{:else}
  <section class="admin-card" aria-labelledby="accounts-heading">
    <h2 id="accounts-heading">Find an account</h2>
    <p class="muted">
      A taken-down user cannot sign in, change the handle or delete the account,
      and the handle stops resolving here. The stock PDS refuses it the service
      token a move to another PDS needs, so reverse the takedown first to let
      the user move. Takedowns of records and blobs stay on the PDS. To delete
      an account, call com.atproto.admin.deleteAccount on Entryway, never on the
      PDS.
    </p>
    <form method="get" action="/admin/accounts" class="admin-form">
      <label for="account-query">Handle or DID</label>
      <Input
        id="account-query"
        name="q"
        type="text"
        value={query}
        placeholder="alice.example.com or did:plc:..."
        required
      />
      <div class="admin-form-actions">
        <Button type="submit">Look up</Button>
      </div>
    </form>
  </section>

  {#if notFound}
    <section class="admin-card" data-testid="account-not-found">
      <p role="alert">No account matches this handle or DID.</p>
    </section>
  {/if}

  {#if account}
    <section
      class="admin-card"
      aria-labelledby="account-heading"
      data-testid="account-result"
    >
      <h2 id="account-heading">{account.handle}</h2>
      <dl>
        <dt>DID</dt>
        <dd><code>{account.did}</code></dd>
        <dt>PDS</dt>
        <dd>
          <a href={`/admin/pds/${encodeURIComponent(account.hostId)}`}>
            {account.hostId}
          </a>
        </dd>
        <dt>Status</dt>
        <dd>{account.accountStatus}</dd>
        <dt>Takedown</dt>
        <dd data-testid="account-takedown">
          {#if account.applied}
            Taken down{#if account.ref}, reference <code>
                {account.ref}
              </code>{/if}
          {:else}
            None
          {/if}
        </dd>
      </dl>
      {#if !account.confirmed}
        <p class="muted" data-testid="account-takedown-pending">
          The PDS has not confirmed this yet.
        </p>
      {/if}

      {#if account.applied}
        <form
          method="post"
          action="/admin/accounts/takedown"
          class="admin-form"
        >
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="did" value={account.did} />
          <input type="hidden" name="applied" value="false" />
          <div class="admin-form-actions">
            <Button type="submit">Reverse takedown</Button>
          </div>
        </form>
      {:else if canTakeDown}
        <form
          method="post"
          action="/admin/accounts/takedown"
          class="admin-form"
        >
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="did" value={account.did} />
          <input type="hidden" name="applied" value="true" />
          <label for="takedown-ref">Reference (optional)</label>
          <Input
            id="takedown-ref"
            name="ref"
            type="text"
            maxlength={256}
            placeholder="A case or ticket number"
          />
          <div class="admin-form-actions">
            <Button type="submit">Take down account</Button>
          </div>
        </form>
      {:else}
        <p class="muted">
          This account is {account.accountStatus} and cannot be taken down.
        </p>
      {/if}
    </section>
  {/if}
{/if}
