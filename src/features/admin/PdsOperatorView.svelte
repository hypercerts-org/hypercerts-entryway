<script lang="ts">
  import type { ComponentProps } from "svelte";
  import AdminKeysPanel from "./AdminKeysPanel.svelte";
  import {
    healthLabel,
    isSpacesMigrationComplete,
    spacesMigrationBadge,
    unpublishedKemCount,
  } from "./host-health.js";
  import type { AdminPdsHostStatus } from "./types.js";

  interface Props {
    host: AdminPdsHostStatus;
    adminKeys: ComponentProps<typeof AdminKeysPanel>;
  }

  let { host, adminKeys }: Props = $props();

  const { health, incident } = $derived(host);
  const label = $derived(healthLabel(host));

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
  const probe = (ok: boolean | null) =>
    ok === null ? "Not checked" : ok ? "Passed" : "Failed";
</script>

<section
  class="admin-card"
  aria-labelledby="pds-status-heading"
  data-testid="pds-operator-status"
>
  <h2 id="pds-status-heading">Status</h2>
  <dl>
    <dt>Service DID</dt>
    <dd>
      {#if host.serviceDid}<code>{host.serviceDid}</code>{:else}None yet{/if}
    </dd>
    <dt>Public URL</dt>
    <dd>{host.publicUrl ?? "None yet"}</dd>
    <dt>Association</dt>
    <dd data-testid="pds-association">{host.association}</dd>
    <dt>Lifecycle</dt>
    <dd data-testid="pds-lifecycle">{host.lifecycle}</dd>
  </dl>
  <p>
    <a
      href={`/admin/accounts?hostId=${encodeURIComponent(host.hostId)}`}
      data-testid="pds-accounts-link"
    >
      View accounts on this PDS
    </a>
  </p>
</section>

<section class="admin-card" aria-labelledby="pds-health-heading">
  <h2 id="pds-health-heading">Health</h2>
  <p>
    <span
      class={`admin-badge admin-badge-${label.tone}`}
      data-testid="pds-health-badge"
    >
      {label.text}
    </span>
  </p>
  {#if health}
    <dl>
      <dt>Public address</dt>
      <dd>{probe(health.publicOk)}</dd>
      <dt>Internal address</dt>
      <dd>{probe(health.internalOk)}</dd>
      <dt>Last check</dt>
      <dd>
        {health.observedAt === null ? "Never" : formatTime(health.observedAt)}
      </dd>
      {#if health.spacesMigration}
        {@const sm = health.spacesMigration}
        {@const smBadge = spacesMigrationBadge(sm)}
        {@const smUnpublished = unpublishedKemCount(sm)}
        <dt>Spaces migration</dt>
        <dd data-testid="pds-operator-spaces-migration">
          {#if smBadge}
            <span class={`admin-badge admin-badge-${smBadge.tone}`}>
              {smBadge.text}
            </span>
          {/if}
          Publisher: <code>{sm.publisher}</code>
          {#if isSpacesMigrationComplete(sm)}
            · Complete
          {:else if sm.total !== undefined}
            {#if smUnpublished !== null}
              · Unpublished: {smUnpublished}
            {/if}
            · Keys published: {sm.keysPublished ?? 0}/{sm.total} · Stores migrated:
            {sm.storesMigrated ?? 0}/{sm.total}
          {/if}
        </dd>
      {/if}
    </dl>
  {/if}
  {#if incident}
    <p data-testid="pds-incident">
      {incident.state === "open" ? "Open incident" : "Latest incident"}:
      <code>{incident.cause}</code>, since {formatTime(
        incident.openedAt,
      )}{#if incident.closedAt !== null}, closed {formatTime(
          incident.closedAt,
        )}{/if}
    </p>
  {/if}
</section>

<AdminKeysPanel {...adminKeys} />
