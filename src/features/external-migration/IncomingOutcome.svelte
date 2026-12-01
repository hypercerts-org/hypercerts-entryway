<script lang="ts">
  import { ErrorMessage } from "@hypercerts-org/ui-svelte";

  interface Props {
    /** A refused request: its message, and whether recovery is pending. */
    failure?: { message: string; recovery: boolean } | null;
    /** The saved user's own arrival after a repeated preparation. */
    existing?: { operationId: string; version: number } | null;
    /** A completed request's fields; secret ones are shown only once. */
    result?: { fields: [string, string][]; secret: boolean } | null;
  }
  let { failure = null, existing = null, result = null }: Props = $props();
</script>

{#if failure}
  <ErrorMessage>{failure.message}</ErrorMessage>
  {#if failure.recovery}
    <p>
      Your saved migration is still pending. Contact the service operator;
      retrying or signing in again alone cannot settle an uncertain server
      request.
    </p>
  {/if}
  <p><a href="/incoming">Back to incoming migration</a></p>
  {#if existing}
    <p role="status">
      You already have an incoming migration for this DID. Its operation ID is <code>
        {existing.operationId}
      </code>
      (version {existing.version}). Your arrival code cannot be shown again;
      open it to renew the code or continue.
    </p>
    <p>
      <a
        href={`/incoming?operationId=${encodeURIComponent(existing.operationId)}`}
      >
        Open this migration
      </a>
    </p>
  {/if}
{:else if result}
  {#if result.secret}
    <p>
      Copy these now. They are shown once and are not stored in a readable form.
      Do not share them.
    </p>
  {/if}
  <dl class="identity">
    {#each result.fields as [name, value] (name)}
      <dt>{name}</dt>
      <dd><code>{value}</code></dd>
    {/each}
  </dl>
  <p><a href="/incoming">Back</a></p>
{/if}
