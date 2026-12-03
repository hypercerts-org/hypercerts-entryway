<script lang="ts">
  import { Button } from "@hypercerts-org/ui-svelte";

  interface Props {
    /** The client's validated redirect URI. */
    action: string;
    fields: [string, string][];
  }
  let { action, fields }: Props = $props();
</script>

<p>Continue back to your application.</p>
<form id="callback" method="post" {action}>
  {#each fields as [name, value] (name)}
    <input type="hidden" {name} {value} />
  {/each}
  <Button type="submit" class="primary-action">Continue</Button>
</form>
