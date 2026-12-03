<script lang="ts">
  type Server = { id: string; url?: string };
  type Migration = {
    id: string;
    phase: string;
    targetPdsId: string;
    updatedAt: string | number | Date;
  };
  let {
    servers,
    pdsId,
    csrf,
    did,
    migrationState,
    recoveryRequired,
    registry = false,
  }: {
    servers: Server[];
    pdsId: string;
    csrf: string;
    did: string;
    migrationState: Migration | null;
    recoveryRequired: boolean;
    registry?: boolean;
  } = $props();
  let destinations = $derived(servers.filter((server) => server.id !== pdsId));
  let pending = $derived(
    migrationState && !["complete", "refused"].includes(migrationState.phase),
  );
  // A registry destination is named by its saved ID: the current eligible
  // list may no longer contain it, and its URL belongs to a host revision.
  let target = $derived(
    migrationState &&
      ((registry
        ? undefined
        : servers.find((server) => server.id === migrationState?.targetPdsId)
            ?.url) ??
        migrationState.targetPdsId),
  );
  function stamp(value: string | number | Date) {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`
      : "Unknown";
  }
</script>

<section id="migration" aria-labelledby="migration-title">
  <h2 id="migration-title">Move your data server</h2>
  <p>
    Move this account's repository and blobs to another enrolled data server
    while keeping its DID and handle. Writes pause during the transfer, and all
    browser and application sessions and app passwords are revoked. The old
    server retains a deactivated copy.
  </p>
  {#if migrationState}
    <p role="status">
      {#if pending}Your migration to {target} is unfinished. {recoveryRequired
          ? "Contact the service operator; retrying alone cannot settle the uncertain server request."
          : "Continue the saved migration."} Keep repository writes paused until it
        completes.{:else if migrationState.phase === "refused"}The migration to {target}
        was refused.{:else}Last migration completed to {target}.{/if} Last updated
      {stamp(migrationState.updatedAt)}.
    </p>
  {/if}
  {#if pending && migrationState}
    <form method="post" action="/account/migration-confirm">
      <input type="hidden" name="csrf" value={csrf} /><input
        type="hidden"
        name="did"
        value={did}
      /><input
        type="hidden"
        name="pdsId"
        value={migrationState.targetPdsId}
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
  {:else if destinations.length}
    <form method="post" action="/account/migration-request">
      <input type="hidden" name="csrf" value={csrf} /><input
        type="hidden"
        name="did"
        value={did}
      /><label>
        Destination data server<select name="pdsId" required>
          {#if registry}<option value="" selected disabled>
              Choose a data server
            </option>{/if}
          {#each destinations as server (server.id)}<option value={server.id}>
              {server.id}{server.url ? ` — ${server.url}` : ""}
            </option>{/each}
        </select>
      </label><button type="submit">Start data server migration</button>
    </form>
  {:else}<p>
      No other data server is currently available. Try again later.
    </p>{/if}
</section>
