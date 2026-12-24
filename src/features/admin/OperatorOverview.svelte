<script lang="ts">
  import { ChevronRight } from "@lucide/svelte";
  import { healthLabel } from "./host-health.js";
  import type { AdminPdsHostStatus } from "./types.js";

  interface Props {
    /** The PDSes of the operator, never empty. */
    hosts: AdminPdsHostStatus[];
  }

  let { hosts }: Props = $props();
</script>

<p class="muted">
  You can see the status of these PDSes, manage the accounts on them and issue
  invite codes for them.
</p>

<div class="admin-host-list" data-testid="operator-pds-list">
  {#each hosts as host (host.hostId)}
    {@const health = healthLabel(host)}
    <a
      class="admin-host-card"
      href={`/admin/pds/${encodeURIComponent(host.hostId)}`}
      data-testid={`pds-row-${host.hostId}`}
    >
      <div class="admin-host-primary">
        <div class="admin-host-title-row">
          <strong>{host.hostId}</strong>
          <span class={`admin-badge admin-badge-${health.tone}`}>
            {health.text}
          </span>
          {#if host.association === "associated"}
            <span class="admin-badge admin-badge-neutral">
              {host.lifecycle}
            </span>
          {/if}
          {#if host.incident?.state === "open"}
            <span class="admin-badge admin-badge-error">Open incident</span>
          {/if}
        </div>
        {#if host.publicUrl}
          <div class="admin-host-meta"><span>{host.publicUrl}</span></div>
        {/if}
      </div>
      <ChevronRight aria-hidden="true" size={20} class="admin-chevron" />
    </a>
  {/each}
</div>
