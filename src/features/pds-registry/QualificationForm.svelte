<script lang="ts">
  import { Button, Input, Select } from "@hypercerts-org/ui-svelte";

  interface Props {
    hostId: string;
    revision: number;
    requestKey: string;
    methods: readonly string[];
  }
  let { hostId, revision, requestKey, methods }: Props = $props();
</script>

<p>Candidate: <strong>{hostId}</strong>, revision {revision}.</p>
<p>
  This issues a short-lived grant for one test write. It does not qualify or
  promote the deployment. Protect the downloaded grant and give it only to the
  route controller.
</p>
<form method="post" class="signup-form">
  <input type="hidden" name="revision" value={revision} />
  <input type="hidden" name="requestKey" value={requestKey} />
  <label for="method">Test method</label>
  <Select id="method" name="method">
    {#each methods as method (method)}<option>{method}</option>{/each}
  </Select>
  <label for="intent">Test intent digest</label>
  <Input
    id="intent"
    name="intentDigest"
    required
    pattern={"sha256:[0-9a-f]{64}"}
    maxlength={71}
  />
  <Button type="submit" class="primary-action">Authorize test write</Button>
</form>
