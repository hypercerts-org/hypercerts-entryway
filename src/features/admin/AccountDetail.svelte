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
    /** Whether this reader's changes leave the browser sign-in at Entryway. */
    keepsSignIn: boolean;
    /** Why this reader may not set the email or the password of the account, or
     * delete it. Null for a reader who may. */
    protectedChangeRefusal: string | null;
    account: AdminAccountDetail;
    /** What to type to confirm a change: the handle, or the DID without one. */
    confirmation: string;
    /** Whether this process can change accounts. One that started before the
     * authority was activated cannot. */
    actionsAvailable: boolean;
    isActivated: boolean;
    /** The id of the move that the form on this page starts. */
    newTransferId: string;
  }

  let {
    csrf,
    keepsSignIn,
    protectedChangeRefusal,
    account,
    confirmation,
    actionsAvailable,
    isActivated,
    newTransferId,
  }: Props = $props();

  // A taken-down account can be released in any state.
  const isSetUp = $derived(["active", "deactivated"].includes(account.status));
  const canTakeDown = $derived(!account.takedown.applied && isSetUp);
  const canBeDeleted = $derived(actionsAvailable && isSetUp);
  const canDelete = $derived(canBeDeleted && protectedChangeRefusal === null);
  const canReceiveMail = $derived(
    !["deleted", "departed"].includes(account.status),
  );
  const canMove = $derived(
    actionsAvailable &&
      account.status === "active" &&
      !account.takedown.applied &&
      !account.departureHold &&
      !account.transfer &&
      account.moveDestinations.length > 0,
  );
  // An administrator of one of the two PDSes cannot cancel the move.
  const canCancelMove = $derived(
    actionsAvailable &&
      account.move?.authorizedBy === "admin" &&
      !account.move.otherPds &&
      !["complete", "refused"].includes(account.move.phase),
  );
  const MOVE_AUTHORITIES = {
    owner: "The owner",
    "host-drain": "A host drain",
    admin: "An administrator",
  };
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
    {#if account.browserSessions !== undefined}
      <dt>Browser sessions</dt>
      <dd>
        {account.browserSessions}. Shared by every account of this sign-in
        identity.
      </dd>
    {/if}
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
    {#if keepsSignIn}
      <p class="muted">
        This ends the OAuth sessions and grants, the remembered devices and the
        password sessions of this account, so every browser and app has to sign
        in to it again. The browser sign-in at Entryway itself does not end. The
        main password and the app passwords still work.
      </p>
    {:else}
      <p class="muted">
        This ends the OAuth sessions and grants, the remembered devices, the
        password sessions and the browser sign-in at Entryway, which is shared
        by every account of this sign-in identity. The main password and the app
        passwords still work.
      </p>
    {/if}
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
        The PDS stops serving the repository, and
        {#if keepsSignIn}
          every session of the account ends, but not the browser sign-in at
          Entryway itself.
        {:else}
          every session ends.
        {/if}
        No deletion is scheduled, and the user can reactivate the account. A takedown
        is the choice that the user cannot undo.
      </p>
      <p class="muted">
        If the PDS does not confirm the change, authorize its recovery and
        repeat the change. After that, use "Revoke all sessions" to end any
        {keepsSignIn ? "session of the account" : "sign-in"} made meanwhile.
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
  {#if account.move}
    <h3>Latest move between managed PDSs</h3>
    <dl data-testid="account-move">
      <dt>Phase</dt>
      <dd>
        {account.move.phase}{#if account.move.abandoned}, cancelled before it
          started{/if}
      </dd>
      <dt>From</dt>
      <dd>{account.move.sourceHostId ?? "another PDS"}</dd>
      <dt>To</dt>
      <dd>{account.move.targetHostId ?? "another PDS"}</dd>
      <dt>Authorized by</dt>
      <dd>{MOVE_AUTHORITIES[account.move.authorizedBy]}</dd>
      <dt>Last error</dt>
      <dd>
        {#if account.move.lastError}
          <code>{account.move.lastError}</code>
        {:else}
          None
        {/if}
      </dd>
      <dt>Updated</dt>
      <dd>{formatTime(account.move.updatedAt)}</dd>
    </dl>
    {#if canCancelMove}
      <p class="muted">
        Only a move that has not started can be cancelled. Entryway keeps trying
        to finish any other one. When a request below has an uncertain outcome,
        authorize its recovery first.
      </p>
      <form
        method="post"
        action="/admin/accounts/move/cancel"
        class="admin-form"
      >
        {@render hidden("csrf", csrf)}
        {@render hidden("did", account.did)}
        {@render hidden("transferId", account.move.transferId)}
        {@render target()}
        {@render checkedConfirmation("Cancel the move of this account")}
        <div class="admin-form-actions">
          <Button type="submit">Cancel move</Button>
        </div>
      </form>
    {/if}
  {/if}
  {#if account.operationPending}
    <p>An operation on this account is unfinished.</p>
  {/if}
  <h3>External attempts with an uncertain outcome</h3>
  {#if account.attemptsHidden}
    <p data-testid="account-attempts-hidden">
      An unfinished request on this account is not shown here. Ask a fleet
      administrator.
    </p>
  {/if}
  {#if !account.attempts}
    <p class="muted" data-testid="account-attempts-unavailable">
      Not available on this node.
    </p>
  {:else if account.attempts.length === 0}
    {#if !account.attemptsHidden}<p class="muted">None</p>{/if}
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
          {@render hidden("attemptTarget", attempt.target)}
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
          {@render checkedConfirmation("Authorize recovery on this account")}
          <div class="admin-form-actions">
            <Button type="submit">Authorize recovery</Button>
          </div>
        </form>
      {/if}
    {/each}
  {/if}
</section>

{#if canMove}
  <section
    class="admin-card"
    aria-labelledby="account-move-heading"
    data-testid="account-move-form"
  >
    <h2 id="account-move-heading">Move to another PDS</h2>
    <p>
      The owner is not asked. The account is unavailable while the move runs.
    </p>
    <ul>
      <li>
        Entryway signs the change of the DID document with its own key. It
        refuses the move when that key is not one of the DID's rotation keys,
        which can be so for an imported account.
      </li>
      <li>
        The DID document names the new PDS, and the repository signing key and
        the <code>#atproto_kem</code> key change to keys of that PDS.
      </li>
      <li>
        Every session and every app password of the account ends, when the move
        starts and again when it completes. The user signs in again; the main
        password stays.
      </li>
      <li>
        {#if keepsSignIn}
          The browser sign-in at Entryway itself does not end.
        {:else}
          The browser sign-in at Entryway ends as well, for every account of
          this sign-in identity.
        {/if}
      </li>
      <li>
        The repository and its blobs are copied. Spaces data is not copied.
      </li>
      <li>
        A move copies at most 1,000 blobs, and 256 MiB of repository and blobs,
        unless this Entryway is configured otherwise. An account with too many
        blobs, or with a blob that is taken down or missing on its PDS, is
        refused at once. Too many bytes are found only half-way: the account
        then stays deactivated until the limit is raised.
      </li>
    </ul>
    <form method="post" action="/admin/accounts/move" class="admin-form">
      {@render hidden("csrf", csrf)}
      {@render hidden("did", account.did)}
      {@render hidden("transferId", newTransferId)}
      <label for="account-move-destination">Destination PDS</label>
      <Select id="account-move-destination" name="targetHostId">
        {#each account.moveDestinations as hostId (hostId)}
          <option value={hostId}>{hostId}</option>
        {/each}
      </Select>
      {@render typedConfirmation("account-move-confirm")}
      {@render target()}
      <p class="muted">
        This can take some minutes. The page loads again when the move is
        complete or has stopped.
      </p>
      <div class="admin-form-actions">
        <Button type="submit">Move account</Button>
      </div>
    </form>
  </section>
{/if}

{#if actionsAvailable && isSetUp}
  <section
    class="admin-card"
    aria-labelledby="account-email-heading"
    data-testid="account-email"
  >
    <h2 id="account-email-heading">Change email</h2>
    {#if protectedChangeRefusal !== null}
      <p>{protectedChangeRefusal}. The same holds for its password.</p>
    {:else}
      <p class="muted">
        {#if keepsSignIn}
          This removes the password, the app passwords and every session of the
          account. The browser sign-in at Entryway itself does not end, but it
          no longer opens this account.
        {:else}
          This removes the password, the app passwords, every session and the
          browser sign-in link.
        {/if}
        The new address stays unconfirmed, so an email code cannot sign the user in
        until they recover through a backup email, or confirm the address with a new
        password that you set through XRPC.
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
    {/if}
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
    {#if canDelete && keepsSignIn}
      Delete an account below, never on the PDS.
    {:else if canDelete}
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
    <p class="muted" data-testid="account-actions-unavailable">
      {#if isActivated}
        The authority is activated, but this Entryway process started before
        that. Restart Entryway to use takedowns and the other account actions.
      {:else}
        Takedowns and other account actions are available after the authority is
        activated and Entryway is restarted.
      {/if}
    </p>
  {:else if account.takedown.applied}
    <form method="post" action="/admin/accounts/takedown" class="admin-form">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="did" value={account.did} />
      <input type="hidden" name="applied" value="false" />
      {@render target()}
      {@render checkedConfirmation("Reverse the takedown of this account")}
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
      {@render checkedConfirmation("Take this account down")}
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

{#if canBeDeleted}
  <section
    class="admin-card"
    aria-labelledby="account-delete-heading"
    data-testid="account-delete"
  >
    <h2 id="account-delete-heading">Delete account</h2>
    {#if protectedChangeRefusal !== null}
      <p>{protectedChangeRefusal}.</p>
    {:else}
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
    {/if}
  </section>
{/if}
