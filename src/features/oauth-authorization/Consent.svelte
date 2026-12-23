<script lang="ts">
  import { Avatar, Button } from "@hypercerts-org/ui-svelte";
  import { clientAddress } from "./client-address.js";

  interface Props {
    flow: string;
    csrf: string;
    did: string;
    handle: string;
    clientId: string;
    /** The app's own name. Pass it only for a trusted client. */
    clientName?: string;
    scopes: {
      label: string;
      values: { value: string; description: string }[];
    }[];
    canChoose: boolean;
  }
  let {
    flow,
    csrf,
    did,
    handle,
    clientId,
    clientName = "",
    scopes,
    canChoose,
  }: Props = $props();
  const address = $derived(clientAddress(clientId));
</script>

<div class="consent-identity">
  <Avatar name={handle} size="sm" />
  <div class="consent-identity-details">
    <strong>{handle}</strong><small>{did}</small>
  </div>
</div>
<div class="consent-client">
  <p>
    {#if clientName}<strong>{clientName}</strong>{:else if address.loopback}An
      application on your device{:else}An application{/if} requests access.
  </p>
  <p>
    Application address:
    <code>{address.scheme}<strong>{address.host}</strong>{address.rest}</code>
  </p>
</div>
<ul class="scope-list">
  {#each scopes as scope (scope)}
    <li>
      <strong class="scope-label">{scope.label}</strong>
      {#each scope.values as item (item.value)}
        <div class="scope-detail">
          <p>{item.description}</p>
          <code>{item.value}</code>
        </div>
      {/each}
    </li>
  {/each}
</ul>
<form method="post" action="/auth/consent" class="consent-actions">
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <input type="hidden" name="did" value={did} />
  <Button class="primary-action" type="submit" name="decision" value="approve">
    Allow access
  </Button>
  <Button
    variant="secondary"
    class="secondary-action"
    type="submit"
    name="decision"
    value="deny"
  >
    Cancel
  </Button>
</form>

<div class="consent-account-actions">
  {#if canChoose}
    <form method="post" action="/auth/choose">
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="csrf" value={csrf} />
      <Button variant="ghost" class="secondary-action" type="submit">
        Choose a different account
      </Button>
    </form>
    <form method="post" action="/auth/another-account">
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="csrf" value={csrf} />
      <Button variant="ghost" class="secondary-action" type="submit">
        Use another email address
      </Button>
    </form>
  {/if}
</div>
