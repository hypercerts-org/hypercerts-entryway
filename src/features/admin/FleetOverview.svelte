<script lang="ts">
  import {
    Activity,
    AlertTriangle,
    CheckCircle2,
    ChevronRight,
    Clock,
    Plus,
    Server,
  } from "@lucide/svelte";
  import type { AdminHostListItem, VerifierPolicyAction } from "./types.js";

  interface Props {
    phase: string;
    generation: number;
    hosts: AdminHostListItem[];
    csrf: string;
  }

  let { phase, generation, hosts, csrf }: Props = $props();

  const healthyCount = $derived(
    hosts.filter((h) => h.health?.state === "healthy" && h.health?.fresh)
      .length,
  );
  const associatedCount = $derived(
    hosts.filter((h) => h.association === "associated").length,
  );
  const policyHosts = $derived(
    hosts.flatMap(({ hostId, policyAction }) =>
      policyAction ? [{ hostId, policyAction }] : [],
    ),
  );

  const policySteps: Record<VerifierPolicyAction, string> = {
    "resolve-successor": "resolve the pending successor revision",
    advance: "advance the verifier policy",
    check: "run an outbound check under the new policy",
    reauthorize: "reauthorize the active revision",
  };

  function healthLabel(host: AdminHostListItem): {
    text: string;
    tone: "ok" | "warn" | "error" | "muted";
  } {
    if (host.association !== "associated")
      return { text: "Not associated", tone: "muted" };
    const h = host.health;
    if (!h) return { text: "No samples", tone: "muted" };
    if (h.state === "unhealthy") return { text: "Unhealthy", tone: "error" };
    if (h.split) return { text: "Split probe", tone: "warn" };
    if (h.state === "healthy" && !h.fresh)
      return { text: "Stale", tone: "warn" };
    if (h.state === "healthy") return { text: "Healthy", tone: "ok" };
    return { text: "Unknown", tone: "muted" };
  }

  function formatTime(ms: number | null | undefined): string {
    if (!ms || !Number.isFinite(ms)) return "Never";
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

{#if phase === "bootstrap"}
  <div class="admin-banner admin-banner-warn" data-testid="bootstrap-banner">
    <div>
      <strong>Bootstrap phase (generation {generation})</strong>
      <p>
        Account and OAuth routes remain inactive until at least one PDS is
        staged, checked, attested, and associated, and you activate registry
        serving.
      </p>
    </div>
    <div class="admin-banner-actions">
      {#if associatedCount > 0}
        <form method="post" action="/admin/authority/activate">
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="expectedGeneration" value={generation} />
          <button type="submit">Activate registry serving</button>
        </form>
      {:else}
        <a class="button" href="/admin/authority">View trust &amp; phase</a>
      {/if}
    </div>
  </div>
{/if}

{#if policyHosts.length > 0}
  <div
    class="admin-banner admin-banner-warn"
    data-testid="policy-change-banner"
  >
    <div>
      <strong>
        Verifier policy changed for {policyHosts.length}
        {policyHosts.length === 1 ? "host" : "hosts"}
      </strong>
      <p>
        While a host's stored verifier policy differs from this node's, Entryway
        refuses its health samples and outbound checks. Until an associated host
        is then checked and reauthorized, Entryway places no new accounts on it
        and makes no authenticated calls to it.
      </p>
      <ul>
        {#each policyHosts as host (host.hostId)}
          <li>
            <a href={`/admin/pds/${encodeURIComponent(host.hostId)}`}>
              {host.hostId}
            </a>: next, {policySteps[host.policyAction]}
          </li>
        {/each}
      </ul>
    </div>
  </div>
{/if}

<div class="admin-page-header">
  <div>
    <h2>Managed PDS Fleet</h2>
    <p class="muted">
      {hosts.length}
      {hosts.length === 1 ? "host" : "hosts"} registered ·
      {associatedCount} associated · {healthyCount} healthy
    </p>
  </div>
  <a class="button" href="/admin/pds/new" data-testid="add-pds-link">
    <Plus aria-hidden="true" size={18} /> Add PDS
  </a>
</div>

{#if hosts.length === 0}
  <div class="admin-card admin-empty">
    <Server aria-hidden="true" size={32} />
    <h3>No PDS hosts configured yet</h3>
    <p class="muted">
      Stage your first Personal Data Server with its service DID, URLs, and
      credentials, then apply Entryway's public trust settings on the PDS and
      run an outbound check.
    </p>
    <p><a class="button" href="/admin/pds/new">Stage your first PDS</a></p>
  </div>
{:else}
  <div class="admin-host-list" data-testid="pds-fleet-list">
    {#each hosts as host (host.hostId)}
      {@const status = healthLabel(host)}
      {@const activeDrain =
        host.drain?.drain?.state === "active" ? host.drain.drain : null}
      <a
        class="admin-host-card"
        href={`/admin/pds/${encodeURIComponent(host.hostId)}`}
        data-testid={`pds-row-${host.hostId}`}
      >
        <div class="admin-host-primary">
          <div class="admin-host-title-row">
            <strong>{host.hostId}</strong>
            <span class={`admin-badge admin-badge-${status.tone}`}>
              {#if status.tone === "ok"}
                <CheckCircle2 aria-hidden="true" size={14} />
              {:else if status.tone === "error"}
                <AlertTriangle aria-hidden="true" size={14} />
              {:else if status.tone === "warn"}
                <Clock aria-hidden="true" size={14} />
              {:else}
                <Activity aria-hidden="true" size={14} />
              {/if}
              {status.text}
            </span>
            <span class="admin-badge admin-badge-neutral">
              {host.association === "associated"
                ? host.lifecycle
                : "unassociated"}
            </span>
            {#if host.hasPendingSuccessor}
              <span class="admin-badge admin-badge-warn">
                Candidate rev {host.stagedRevision}
              </span>
            {/if}
            {#if host.incident?.open || host.incident?.state === "open"}
              <span class="admin-badge admin-badge-error">Open incident</span>
            {/if}
            {#if host.policyAction}
              <span
                class="admin-badge admin-badge-error"
                data-testid={`pds-policy-badge-${host.hostId}`}
              >
                <AlertTriangle aria-hidden="true" size={14} />
                {host.policyAction === "advance"
                  ? "Verifier policy changed"
                  : "Reauthorization required"}
              </span>
            {/if}
          </div>
          <div class="admin-host-meta">
            {#if host.publicUrl}
              <span>{host.publicUrl}</span>
            {/if}
            {#if host.serviceDid}
              <span><code>{host.serviceDid}</code></span>
            {/if}
          </div>
          <div class="admin-host-submeta muted">
            <span>Order {host.order}</span>
            <span>
              Rev {host.activeRevision ?? host.stagedRevision}
              {host.activeRevision === null ? " (staged)" : " (active)"}
            </span>
            {#if host.health?.observedAt}
              <span>Last check {formatTime(host.health.observedAt)}</span>
            {/if}
            {#if activeDrain}
              <span>
                Draining → {activeDrain.targetHostId}: {activeDrain.counts
                  .complete}
                complete, {activeDrain.counts.pending +
                  activeDrain.counts.admitted}
                remaining
              </span>
            {/if}
          </div>
        </div>
        <ChevronRight aria-hidden="true" size={20} class="admin-chevron" />
      </a>
    {/each}
  </div>
{/if}
