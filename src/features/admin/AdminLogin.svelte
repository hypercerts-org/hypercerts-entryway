<script lang="ts">
  import { Button, ErrorMessage, Input } from "@hypercerts-org/ui-svelte";

  interface Props {
    csrf: string;
    handle?: string;
    error?: string | null;
    unauthorizedDid?: string | null;
    unauthorizedHandle?: string | null;
    phase: string;
  }

  let {
    csrf,
    handle = "",
    error = null,
    unauthorizedDid = null,
    unauthorizedHandle = null,
    phase,
  }: Props = $props();
</script>

{#if unauthorizedDid}
  <ErrorMessage>
    This AT Protocol account is not registered as an Entryway administrator.
  </ErrorMessage>
  <dl class="identity admin-identity-list">
    {#if unauthorizedHandle}
      <dt>Handle</dt>
      <dd>{unauthorizedHandle}</dd>
    {/if}
    <dt>Verified DID</dt>
    <dd><code data-testid="unauthorized-did">{unauthorizedDid}</code></dd>
  </dl>
  <p class="muted">
    Ask an existing administrator to add this DID under Administrators, or sign
    in with an authorized administrator handle.
  </p>
  <p>
    <a class="button primary-action" href="/admin/login">Try another handle</a>
  </p>
{:else}
  <p class="muted">
    Sign in with your AT Protocol handle to manage Entryway's PDS fleet and
    administrators.
    {#if phase === "bootstrap"}
      This Entryway is currently in <strong>bootstrap</strong> phase.
    {/if}
  </p>
  {#if error}
    <ErrorMessage>{error}</ErrorMessage>
  {/if}
  <form method="post" action="/admin/login">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="admin-handle">AT Protocol handle</label>
    <Input
      id="admin-handle"
      name="handle"
      type="text"
      autocomplete="username"
      placeholder="alice.bsky.social"
      value={handle}
      required
    />
    <p class="muted admin-hint">
      Works with handles hosted on this Entryway or any external AT Protocol
      PDS.
    </p>
    <Button class="primary-action" type="submit">
      Continue with AT Protocol
    </Button>
  </form>
{/if}
