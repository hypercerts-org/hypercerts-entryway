<script lang="ts">
  import {
    Button,
    ErrorMessage,
    Input,
    Textarea,
  } from "@hypercerts-org/ui-svelte";
  import type { ArrivalSummary } from "./arrival-summary.js";

  interface Props {
    csrf: string;
    summary: ArrivalSummary | null;
    /** The live sign-in code policy (Admin settings `otpLength`, `otpCharset`). */
    otpLength?: number;
    otpCharset?: "numeric" | "alphanumeric";
  }
  let {
    csrf,
    summary,
    otpLength = 8,
    otpCharset = "numeric",
  }: Props = $props();
  const numeric = $derived(otpCharset === "numeric");

  const stateText: Record<ArrivalSummary["state"], string> = {
    prepared:
      "Prepared. Your migration tool has not completed the identity handoff yet.",
    "handoff-published":
      "Your identity handoff was published. The destination account has not been created yet.",
    created:
      "The destination account exists but is not yet saved as paused and bound to you.",
    "paused-pending":
      "The destination account exists and is paused. It is not active: it cannot sign in to applications or be changed here until your migration tool finishes and activation is requested.",
    active: "Migration complete. This account is active.",
    cancelled: "This arrival was cancelled.",
  };
  const status = $derived(
    summary?.migrationMode === "staged" && summary.state === "prepared"
      ? "Prepared. Your migration tool can now request a paused destination account while your DID remains at the source."
      : summary
        ? stateText[summary.state]
        : "",
  );
  const staged = $derived(
    summary?.migrationMode === "staged" && summary.approvedRotationKeys
      ? summary.approvedRotationKeys
      : null,
  );
  const awaitingHandoff = $derived(
    summary?.state === "prepared" || summary?.state === "handoff-published",
  );
</script>

{#snippet otp()}
  <label>
    Fresh email code<Input
      name="otp"
      type="text"
      inputmode={numeric ? "numeric" : "text"}
      autocomplete="one-time-code"
      autocapitalize={numeric ? "off" : "characters"}
      spellcheck="false"
      pattern={numeric ? "[0-9]+" : "[A-Za-z0-9]+"}
      minlength={otpLength}
      maxlength={otpLength}
      data-otp-length={otpLength}
      data-otp-charset={otpCharset}
      required
    />
  </label>
{/snippet}
{#snippet operation(arrival: ArrivalSummary)}
  <input type="hidden" name="csrf" value={csrf} />
  <input type="hidden" name="operationId" value={arrival.operationId} />
  <input type="hidden" name="expectedVersion" value={String(arrival.version)} />
{/snippet}
{#snippet renew(arrival: ArrivalSummary)}
  <form method="post" action="/incoming/renew">
    {@render operation(arrival)}
    {@render otp()}
    <Button type="submit">Renew arrival code</Button>
  </form>
{/snippet}
{#snippet resume(arrival: ArrivalSummary)}
  <form method="post" action="/incoming/resume">
    <input type="hidden" name="csrf" value={csrf} />
    <input type="hidden" name="operationId" value={arrival.operationId} />
    <Button type="submit" variant="secondary">Resume saved steps</Button>
  </form>
{/snippet}

{#if !summary}
  <p>
    Move an existing account to this service. You keep your DID. Your migration
    tool transfers your data and decides when to ask for activation; this
    service does not check that your data is complete.
  </p>
  <form method="post" action="/incoming/code">
    <input type="hidden" name="csrf" value={csrf} />
    <Button type="submit" variant="secondary">
      Send me a fresh email code
    </Button>
  </form>
  <section aria-labelledby="incoming-prepare">
    <h2 id="incoming-prepare">Prepare an arrival</h2>
    <p>
      Enter the new destination handle and the code from your email. You receive
      an arrival code once; give it to your migration tool.
    </p>
    <form method="post" action="/incoming/prepare">
      <input type="hidden" name="csrf" value={csrf} />
      <label>
        Your DID<Input
          name="did"
          type="text"
          maxlength="64"
          autocomplete="off"
          required
        />
      </label>
      <label>
        Destination handle<Input
          name="handle"
          type="text"
          maxlength="253"
          autocomplete="off"
          aria-describedby="handle-help"
          required
        />
      </label>
      <small id="handle-help">
        Use a name under this service's domain, or a domain that already points
        to your DID.
      </small>
      <label>
        Source rotation keys to retire at cutover (optional, staged migration
        only)<Textarea
          name="retireRotationKeys"
          maxlength="1000"
          aria-describedby="retirement-help"
        />
      </label>
      <p id="retirement-help">
        Leave this empty to keep every existing recovery key. To remove a key,
        enter its full did:key on a separate line. Review the approved list
        before authorizing the move at your source.
      </p>
      {@render otp()}
      <Button type="submit" class="primary-action">Prepare arrival</Button>
    </form>
  </section>
  <section aria-labelledby="incoming-open">
    <h2 id="incoming-open">Open a saved arrival</h2>
    <form method="get" action="/incoming">
      <label>
        Operation ID<Input name="operationId" maxlength="200" required />
      </label>
      <Button type="submit" variant="secondary">Open</Button>
    </form>
  </section>
{:else}
  <dl class="identity">
    <dt>Operation</dt>
    <dd><code>{summary.operationId}</code></dd>
    <dt>DID</dt>
    <dd>{summary.did}</dd>
    <dt>Handle</dt>
    <dd>{summary.handle}</dd>
    <dt>Version</dt>
    <dd>{summary.version}</dd>
  </dl>
  <p role="status">{status}</p>
  {#if summary.unresolvedAttempt}
    <ErrorMessage>
      A saved server request is unresolved. Choose "Resume saved steps" once; if
      this notice stays, contact the service operator.
    </ErrorMessage>
  {/if}
  {#if awaitingHandoff}
    {@render renew(summary)}
    {@render resume(summary)}
  {/if}
  {#if staged}
    <p>Approved rotation keys, in priority order</p>
    <ol>
      {#each staged as key (key)}<li><code>{key}</code></li>{/each}
    </ol>
    {#if summary.mayReapproveSource}
      <p>
        If your source handle or metadata changed during transfer, review the
        updated public identity with your migration tool and confirm its PLC
        head. Changing the source host, signing key or rotation keys requires a
        new custody decision.
      </p>
      <form method="post" action="/incoming/reapprove">
        {@render operation(summary)}
        <label>
          Reviewed source PLC head<Input
            name="expectedPlcHead"
            maxlength="200"
            required
          />
        </label>
        {@render otp()}
        <Button type="submit">Approve source update</Button>
      </form>
    {/if}
    {#if summary.state === "paused-pending"}{@render renew(summary)}{/if}
  {/if}
  {#if summary.state === "created"}{@render resume(summary)}{/if}
  {#if summary.state === "paused-pending"}
    <p>
      Replace the migration credentials if you lost them. Earlier credentials
      stop working, except an access token already issued, which the data server
      accepts until it expires (about five minutes).
    </p>
    <form method="post" action="/incoming/recover">
      {@render operation(summary)}
      {@render otp()}
      <Button type="submit">Replace migration credentials</Button>
    </form>
    <p>
      <strong>
        Activate only after your migration tool has finished transferring and
        checking your data.
      </strong>
      {summary.migrationMode === "staged"
        ? "Certified checks for missing referenced blobs. Your tool must compare the transferred records and blobs with the source."
        : "This service does not check records or blobs, and later changes at the source may not be transferred."}
    </p>
    <form method="post" action="/incoming/activate">
      {@render operation(summary)}
      {@render otp()}
      <Button type="submit" class="primary-action">
        Activate this account
      </Button>
    </form>
    {@render resume(summary)}
  {/if}
  <p><a href="/incoming">Back</a></p>
{/if}
