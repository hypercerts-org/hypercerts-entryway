<script lang="ts">
  type Migration = {
    id: string;
    targetPdsId: string;
    updatedAt: string | number | Date;
  };
  let {
    csrf,
    did,
    migrationState,
    recoveryRequired,
  }: {
    csrf: string;
    did: string;
    migrationState: Migration;
    recoveryRequired: boolean;
  } = $props();
  function stamp(value: string | number | Date) {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`
      : "Unknown";
  }
</script>

<!-- Users cannot start a move here; this only continues one already saved. -->
<section id="migration" aria-labelledby="migration-title">
  <h2 id="migration-title">Unfinished data server migration</h2>
  <p role="status">
    Your migration to {migrationState.targetPdsId} is unfinished. {recoveryRequired
      ? "Contact the service operator; retrying alone cannot settle the uncertain server request."
      : "Continue the saved migration."} Keep repository writes paused until it completes.
    Last updated {stamp(migrationState.updatedAt)}.
  </p>
  <form method="post" action="/account/migration-confirm">
    <input type="hidden" name="csrf" value={csrf} /><input
      type="hidden"
      name="did"
      value={did}
    /><input
      type="hidden"
      name="operationId"
      value={migrationState.id}
    /><button type="submit" disabled={recoveryRequired}>
      {recoveryRequired
        ? "Waiting for operator recovery"
        : "Resume data server migration"}
    </button>
  </form>
</section>
