<script lang="ts">
  let { when, did }: { when?: string; did?: string } = $props();
</script>

{#if when && did}
  <p>
    This account is deactivated and will be deleted after <strong>
      {when}
    </strong>. To keep it, sign in and reactivate it before then.
  </p>
  <a href={`/account?did=${encodeURIComponent(did)}&view=account#lifecycle`}>
    Open account settings
  </a>
{:else}
  <p>
    The PDS repository and account were deleted. The DID history remains
    available in the PLC directory.
  </p>
  <a href="/login">Return to sign in</a>
{/if}
