<script lang="ts">
  import {
    Button,
    Checkbox,
    Input,
    Select,
    Textarea,
  } from "@hypercerts-org/ui-svelte";
  import type { AdminAccountDetail } from "./types.js";

  interface Props {
    csrf: string;
    account: AdminAccountDetail;
    /** What to type to confirm a change: the handle, or the DID without one. */
    confirmation: string;
    /** False before registry serving, when no account can be changed. */
    actionsAvailable: boolean;
  }

  let { csrf, account, confirmation, actionsAvailable }: Props = $props();

  // A taken-down account can be released in any state.
  const isSetUp = $derived(["active", "deactivated"].includes(account.status));
  const canTakeDown = $derived(!account.takedown.applied && isSetUp);
  const canDelete = $derived(actionsAvailable && isSetUp);
  const canReceiveMail = $derived(
    !["deleted", "departed"].includes(account.status),
  );
  const confirmationKind = $derived(
    confirmation === account.did ? "DID" : "handle",
  );

  // The rule of the operation store, written for the HTML `pattern` attribute.
  const REFERENCE_PATTERN = String.raw`[A-Za-z0-9][A-Za-z0-9._:\/\-]{2,199}`;
  const REFERENCE_HELP =
    "3 to 200 letters, digits and . _ : / - without spaces, such as a ticket number.";

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

{#snippet hidden(name: string, value: string)}
  <input type="hidden" {name} {value} />
{/snippet}

{#snippet target()}
  <p data-testid="action-target">
    Account: <strong>{account.handle}</strong>, <code>{account.did}</code>, on
    {account.hostId}
  </p>
{/snippet}

{#snippet checkedConfirmation(label: string)}
  <div class="admin-checkbox-row">
    <Checkbox
      {label}
      name="target"
      value={account.did}
      required
      style="min-height: 0; padding: 0;"
    />
  </div>
{/snippet}

{#snippet typedConfirmation(id: string)}
  <label for={id}>Type the {confirmationKind} to confirm</label>
  <Input
    {id}
    name="confirm"
    type="text"
    required
    autocomplete="off"
    autocapitalize="none"
    spellcheck={false}
  />
{/snippet}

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
  {#if actionsAvailable && isSetUp}
    <h3>Revoke all sessions</h3>
    <p class="muted">
      This ends the OAuth sessions and grants, the remembered devices, the
      password sessions and the browser sign-in at Entryway, which is shared by
      every account of this sign-in identity. The main password and the app
      passwords still work.
    </p>
    <form method="post" action="/admin/accounts/sessions" class="admin-form">
      {@render hidden("csrf", csrf)}
      {@render hidden("did", account.did)}
      {@render target()}
      {@render checkedConfirmation("End the sessions of this account")}
      <div class="admin-form-actions">
        <Button type="submit">Revoke all sessions</Button>
      </div>
    </form>
  {/if}
</section>

{#if actionsAvailable && isSetUp}
  <section
    class="admin-card"
    aria-labelledby="account-status-heading"
    data-testid="account-status-change"
  >
    {#if account.status === "active"}
      <h2 id="account-status-heading">Deactivate account</h2>
      <p class="muted">
        The PDS stops serving the repository, and every session ends. No
        deletion is scheduled, and the user can reactivate the account. A
        takedown is the choice that the user cannot undo.
      </p>
      <p class="muted">
        If the PDS does not confirm the change, authorize its recovery and
        repeat the change. After that, use "Revoke all sessions" to end any
        sign-in made meanwhile.
      </p>
    {:else}
      <h2 id="account-status-heading">Reactivate account</h2>
      {#if account.deleteAfter}
        <p data-testid="account-status-cancels-deletion">
          Reactivation cancels the deletion scheduled for {account.deleteAfter}.
        </p>
      {/if}
    {/if}
    {#if account.status === "deactivated" && (account.takedown.applied || account.departureHold)}
      {#if account.takedown.applied}
        <p class="muted">
          Reverse the takedown before reactivating this account.
        </p>
      {/if}
      {#if account.departureHold}
        <p class="muted">
          This account has a departure hold, so it may have moved to another
          PDS. Resolve the hold before reactivating this account.
        </p>
      {/if}
    {:else}
      <form method="post" action="/admin/accounts/status" class="admin-form">
        {@render hidden("csrf", csrf)}
        {@render hidden("did", account.did)}
        {@render hidden(
          "status",
          account.status === "active" ? "deactivated" : "active",
        )}
        {@render target()}
        {#if account.status === "active"}
          {@render checkedConfirmation("Deactivate this account")}
        {:else}
          {@render checkedConfirmation("Reactivate this account")}
        {/if}
        <div class="admin-form-actions">
          <Button type="submit">
            {account.status === "active" ? "Deactivate" : "Reactivate"}
          </Button>
        </div>
      </form>
    {/if}
  </section>
{/if}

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
        <dt>Worker ID</dt>
        <dd><code>{attempt.workerId}</code></dd>
      </dl>
      {#if attempt.authorization?.action === "retry-if-safe"}
        <p>Recovery is authorized. Retry the saved operation.</p>
      {:else if actionsAvailable}
        <h4>Authorize recovery</h4>
        <p class="muted">
          First make sure that the process that sent this request can no longer
          send it, and that the request has ended or can no longer run at the
          target. Entryway cannot check either; this form records that you did.
        </p>
        <form
          method="post"
          action="/admin/accounts/recovery"
          class="admin-form"
          data-testid="account-recovery-form"
        >
          {@render hidden("csrf", csrf)}
          {@render hidden("did", account.did)}
          {@render hidden("resource", attempt.resource)}
          {@render hidden("operationId", attempt.operationId)}
          {@render hidden("externalAttemptId", attempt.externalAttemptId)}
          {@render hidden("executionAttemptId", attempt.executionAttemptId)}
          {@render hidden("target", attempt.target)}
          {#if attempt.authorization}
            {@render hidden(
              "previousAuthorizationId",
              attempt.authorization.id,
            )}
            {@render hidden(
              "previousAuthorizationVersion",
              String(attempt.authorization.version),
            )}
          {/if}
          <label for={`recovery-isolation-${attempt.externalAttemptId}`}>
            Reference to the evidence that the old process is isolated
          </label>
          <Input
            id={`recovery-isolation-${attempt.externalAttemptId}`}
            name="dispatcherIsolationReference"
            type="text"
            required
            pattern={REFERENCE_PATTERN}
            title={REFERENCE_HELP}
            maxlength={200}
          />
          <label for={`recovery-drain-${attempt.externalAttemptId}`}>
            Reference to the evidence that the request has ended
          </label>
          <Input
            id={`recovery-drain-${attempt.externalAttemptId}`}
            name="upstreamDrainReference"
            type="text"
            required
            pattern={REFERENCE_PATTERN}
            title={REFERENCE_HELP}
            maxlength={200}
          />
          <p class="muted">{REFERENCE_HELP} Never enter a secret.</p>
          <label for={`recovery-action-${attempt.externalAttemptId}`}>
            Action
          </label>
          <Select
            id={`recovery-action-${attempt.externalAttemptId}`}
            name="action"
          >
            {#if !attempt.authorization}
              <option value="observe">Observe the result only</option>
            {/if}
            <option value="retry-if-safe">
              Observe, and send again if that is safe
            </option>
          </Select>
          {@render target()}
          <div class="admin-form-actions">
            <Button type="submit">Authorize recovery</Button>
          </div>
        </form>
      {/if}
    {/each}
  {/if}
</section>

{#if actionsAvailable && isSetUp}
  <section
    class="admin-card"
    aria-labelledby="account-email-heading"
    data-testid="account-email"
  >
    <h2 id="account-email-heading">Change email</h2>
    <p class="muted">
      This removes the password, the app passwords, every session and the
      browser sign-in link. The new address stays unconfirmed, so an email code
      cannot sign the user in until they recover through a backup email, or
      confirm the address with a new password that you set through XRPC.
    </p>
    <form method="post" action="/admin/accounts/email" class="admin-form">
      {@render hidden("csrf", csrf)}
      {@render hidden("did", account.did)}
      <label for="account-new-email">New email address</label>
      <Input
        id="account-new-email"
        name="email"
        type="email"
        required
        maxlength={254}
        autocomplete="off"
      />
      {@render typedConfirmation("account-email-confirm")}
      {@render target()}
      <div class="admin-form-actions">
        <Button type="submit">Change email</Button>
      </div>
    </form>
  </section>
{/if}

{#if actionsAvailable && canReceiveMail}
  <section
    class="admin-card"
    aria-labelledby="account-mail-heading"
    data-testid="account-mail"
  >
    <h2 id="account-mail-heading">Send mail</h2>
    <p class="muted">
      Goes to the primary email. Content with HTML markup is sent as HTML.
    </p>
    <form method="post" action="/admin/accounts/mail" class="admin-form">
      {@render hidden("csrf", csrf)}
      {@render hidden("did", account.did)}
      <label for="account-mail-subject">Subject (optional)</label>
      <Input
        id="account-mail-subject"
        name="subject"
        type="text"
        maxlength={256}
        autocomplete="off"
      />
      <label for="account-mail-content">Content</label>
      <Textarea
        id="account-mail-content"
        name="content"
        rows={8}
        required
        maxlength={16000}
      />
      {@render target()}
      {@render checkedConfirmation("Send to this account")}
      <div class="admin-form-actions">
        <Button type="submit">Send mail</Button>
      </div>
    </form>
  </section>
{/if}

<section class="admin-card" aria-labelledby="account-takedown-heading">
  <h2 id="account-takedown-heading">Takedown</h2>
  <p class="muted">
    A taken-down user cannot sign in, change the handle or delete the account,
    and the handle stops resolving here. The stock PDS refuses it the service
    token a move to another PDS needs, so reverse the takedown first to let the
    user move. Takedowns of records and blobs stay on the PDS.
    {#if canDelete}
      Delete an account below or with com.atproto.admin.deleteAccount at
      Entryway, never on the PDS.
    {/if}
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

  {#if !actionsAvailable}
    <p class="muted">
      Takedowns and other account actions are available after the authority is
      activated.
    </p>
  {:else if account.takedown.applied}
    <form method="post" action="/admin/accounts/takedown" class="admin-form">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="did" value={account.did} />
      <input type="hidden" name="applied" value="false" />
      {@render target()}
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
      {@render target()}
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

{#if canDelete}
  <section
    class="admin-card"
    aria-labelledby="account-delete-heading"
    data-testid="account-delete"
  >
    <h2 id="account-delete-heading">Delete account</h2>
    <p>
      Deletion cannot be undone. The repository and its blobs are deleted with
      the account, and this DID cannot return here. A takedown is the choice
      that can be undone.
    </p>
    <form method="post" action="/admin/accounts/delete" class="admin-form">
      {@render hidden("csrf", csrf)}
      {@render hidden("did", account.did)}
      {@render typedConfirmation("account-delete-confirm")}
      {@render target()}
      <div class="admin-form-actions">
        <Button type="submit">Delete account permanently</Button>
      </div>
    </form>
  </section>
{/if}
