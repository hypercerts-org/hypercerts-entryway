<script lang="ts">
  import { Button, Input } from "@hypercerts-org/ui-svelte";
  import type { AdminRosterEntry } from "./types.js";

  interface Props {
    csrf: string;
    currentAdminDid: string;
    admins: AdminRosterEntry[];
    lookupPreview?: { handle: string; did: string } | null;
  }

  let { csrf, currentAdminDid, admins, lookupPreview = null }: Props = $props();

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

<section class="admin-card" aria-labelledby="add-admin-heading">
  <h2 id="add-admin-heading">Add Administrator</h2>
  <p class="muted">
    Grant admin access to another AT Protocol account by entering their handle
    (resolved to their DID) or entering their DID directly.
  </p>

  {#if lookupPreview}
    <div
      class="admin-banner admin-banner-info"
      data-testid="admin-lookup-preview"
    >
      <div>
        <strong>Confirm resolved account</strong>
        <p>
          Handle <strong>{lookupPreview.handle}</strong> resolves to
          <code>{lookupPreview.did}</code>.
        </p>
      </div>
      <div class="admin-banner-actions">
        <form method="post" action="/admin/admins/add">
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="did" value={lookupPreview.did} />
          <Button type="submit">Confirm &amp; add admin</Button>
        </form>
      </div>
    </div>
  {/if}

  <form method="post" action="/admin/admins/add" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="new-admin-identifier">AT Protocol handle or DID</label>
    <Input
      id="new-admin-identifier"
      name="identifier"
      type="text"
      placeholder="bob.bsky.social or did:plc:..."
      required
    />
    <div class="admin-form-actions">
      <Button type="submit">Add administrator</Button>
      <button
        type="submit"
        class="secondary"
        formaction="/admin/admins/resolve"
      >
        Resolve handle first
      </button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="roster-heading">
  <h2 id="roster-heading">Active Administrators ({admins.length})</h2>
  <p class="muted">
    Any active administrator can remove another administrator—including the
    initial seed DID. At least one administrator must always remain.
  </p>
  <ul class="settings-list" data-testid="admin-roster">
    {#each admins as admin (admin.did)}
      <li data-testid={`admin-row-${admin.did}`}>
        <div>
          <code>{admin.did}</code>
          {#if admin.did === currentAdminDid}
            <span class="admin-badge admin-badge-ok">You</span>
          {/if}
        </div>
        <span>
          Added {formatTime(admin.createdAt)}
          {#if admin.addedByDid}
            by <code>{admin.addedByDid}</code>
          {:else}
            (initial seed)
          {/if}
        </span>
        <div>
          {#if admins.length > 1}
            <form method="post" action="/admin/admins/remove">
              <input type="hidden" name="csrf" value={csrf} />
              <input type="hidden" name="did" value={admin.did} />
              <button type="submit">Remove</button>
            </form>
          {:else}
            <small class="muted">Last admin</small>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
</section>
