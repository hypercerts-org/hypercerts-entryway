<script lang="ts">
  import { Button, Input } from "@hypercerts-org/ui-svelte";
  import type { AdminAccountDetail } from "./types.js";

  interface Props {
    csrf: string;
    account: AdminAccountDetail;
    /** False before registry serving, when no takedown can be set. */
    takedownAvailable: boolean;
  }

  let { csrf, account, takedownAvailable }: Props = $props();

  // Only these can be taken down; a taken-down one can always be released.
  const canTakeDown = $derived(
    !account.takedown.applied &&
      ["active", "deactivated"].includes(account.status),
  );

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

<section
  class="admin-card"
  aria-labelledby="account-identity-heading"
  data-testid="account-identity"
>
  <h2 id="account-identity-heading">Identity and hosting</h2>
  <dl>
    <dt>Handle</dt>
    <dd>{account.handle}</dd>
    <dt>DID</dt>
    <dd><code>{account.did}</code></dd>
    <dt>Primary email</dt>
    <dd>
      {account.email}
      {#if account.emailConfirmed}
        <span class="admin-badge admin-badge-ok">confirmed</span>
      {:else}
        <span class="admin-badge admin-badge-warn">unconfirmed</span>
      {/if}
    </dd>
    <dt>Backup emails</dt>
    <dd>{account.backupEmails.join(", ") || "None"}</dd>
    <dt>Sign-in</dt>
    <dd>
      {#if account.signInBound}
        Bound
      {:else}
        No sign-in binding: this account cannot sign in with an email code
      {/if}
    </dd>
    <dt>PDS</dt>
    <dd>
      <a href={`/admin/pds/${encodeURIComponent(account.hostId)}`}>
        {account.hostId}
      </a>
    </dd>
    <dt>Status</dt>
    <dd data-testid="account-status">{account.status}</dd>
    {#if account.deleteAfter}
      <dt>Scheduled deletion</dt>
      <dd>{account.deleteAfter}</dd>
    {/if}
  </dl>
</section>

{#if account.sharedEmailAccounts.length > 0}
  <section
    class="admin-card"
    aria-labelledby="account-shared-heading"
    data-testid="account-shared-email"
  >
    <h2 id="account-shared-heading">Shared email</h2>
    <p class="muted">These accounts have the same primary email.</p>
    <ul>
      {#each account.sharedEmailAccounts as sibling (sibling.did)}
        <li>
          <a href={`/admin/accounts/${encodeURIComponent(sibling.did)}`}>
            {sibling.handle}
          </a>
          · <code>{sibling.did}</code> · {sibling.hostId} · {sibling.status}
        </li>
      {/each}
    </ul>
    {#if account.sharedEmailMore}
      <p>More accounts share this address; search the list by the address.</p>
    {/if}
  </section>
{/if}

<section
  class="admin-card"
  aria-labelledby="account-sessions-heading"
  data-testid="account-sessions"
>
  <h2 id="account-sessions-heading">Sessions and connected apps</h2>
  <dl>
    <dt>Browser sessions</dt>
    <dd>
      {account.browserSessions}. Shared by every account of this sign-in
      identity.
    </dd>
    {#if account.credentials}
      <dt>Remembered devices</dt>
      <dd>{account.credentials.devices}</dd>
      <dt>OAuth sessions</dt>
      <dd>{account.credentials.oauthSessions}</dd>
      <dt>OAuth grants</dt>
      <dd>{account.credentials.oauthGrants}</dd>
      <dt>Password sessions</dt>
      <dd>{account.credentials.passwordSessions}</dd>
      <dt>App passwords</dt>
      <dd>{account.credentials.appPasswords}</dd>
    {/if}
  </dl>
  {#if !account.credentials}
    <p class="muted" data-testid="account-credentials-unavailable">
      Devices, connected apps and app passwords: not available on this node.
    </p>
  {/if}
</section>

<section
  class="admin-card"
  aria-labelledby="account-operations-heading"
  data-testid="account-operations"
>
  <h2 id="account-operations-heading">Moves and operations</h2>
  <dl>
    <dt>Move</dt>
    <dd>
      {#if !account.transfer}
        None
      {:else if account.transfer.kind === "incoming"}
        Arrival in progress
      {:else}
        Move in progress
      {/if}
    </dd>
    <dt>Departure hold</dt>
    <dd>
      {#if account.departureHold}
        Leaving {account.departureHold.sourceHostId}:
        <code>{account.departureHold.reason}</code>, since {formatTime(
          account.departureHold.createdAt,
        )}
      {:else}
        None
      {/if}
    </dd>
  </dl>
  {#if account.operationPending}
    <p>An operation on this account is unfinished.</p>
  {/if}
  <h3>External attempts with an uncertain outcome</h3>
  {#if !account.attempts}
    <p class="muted" data-testid="account-attempts-unavailable">
      Not available on this node.
    </p>
  {:else if account.attempts.length === 0}
    <p class="muted">None</p>
  {:else}
    {#each account.attempts as attempt (attempt.externalAttemptId)}
      <dl data-testid="account-attempt">
        <dt>Status</dt>
        <dd>{attempt.status}</dd>
        <dt>Resource</dt>
        <dd><code>{attempt.resource}</code></dd>
        <dt>Step</dt>
        <dd>{attempt.step}</dd>
        <dt>Method</dt>
        <dd><code>{attempt.method}</code></dd>
        <dt>Target</dt>
        <dd>{attempt.target}</dd>
        <dt>Operation ID</dt>
        <dd><code>{attempt.operationId}</code></dd>
        <dt>External attempt ID</dt>
        <dd><code>{attempt.externalAttemptId}</code></dd>
        <dt>Execution attempt ID</dt>
        <dd><code>{attempt.executionAttemptId}</code></dd>
      </dl>
    {/each}
  {/if}
</section>

<section class="admin-card" aria-labelledby="account-takedown-heading">
  <h2 id="account-takedown-heading">Takedown</h2>
  <p class="muted">
    A taken-down user cannot sign in, change the handle or delete the account,
    and the handle stops resolving here. The stock PDS refuses it the service
    token a move to another PDS needs, so reverse the takedown first to let the
    user move. Takedowns of records and blobs stay on the PDS. To delete an
    account, call com.atproto.admin.deleteAccount on Entryway, never on the PDS.
  </p>
  <dl>
    <dt>Takedown</dt>
    <dd data-testid="account-takedown">
      {#if account.takedown.applied}
        Taken down{#if account.takedown.ref}, reference <code>
            {account.takedown.ref}
          </code>{/if}
      {:else}
        None
      {/if}
    </dd>
  </dl>
  {#if !account.takedown.confirmed}
    <p class="muted" data-testid="account-takedown-pending">
      The PDS has not confirmed this yet.
    </p>
  {/if}

  {#if !takedownAvailable}
    <p class="muted">
      Takedowns are available after the authority is activated.
    </p>
  {:else if account.takedown.applied}
    <form method="post" action="/admin/accounts/takedown" class="admin-form">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="did" value={account.did} />
      <input type="hidden" name="applied" value="false" />
      <div class="admin-form-actions">
        <Button type="submit">Reverse takedown</Button>
      </div>
    </form>
  {:else if canTakeDown}
    <form method="post" action="/admin/accounts/takedown" class="admin-form">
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
      This account is {account.status} and cannot be taken down.
    </p>
  {/if}
</section>
