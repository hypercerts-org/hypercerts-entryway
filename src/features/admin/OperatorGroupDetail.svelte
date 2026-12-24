<script lang="ts">
  import {
    Button,
    Checkbox,
    Input,
    Select,
    Textarea,
  } from "@hypercerts-org/ui-svelte";
  import type { OperatorGroupDetail } from "./types.js";

  interface Props {
    csrf: string;
    group: OperatorGroupDetail;
    /** The hosts not granted to the group yet. */
    grantableHostIds: string[];
    /** The account to confirm as a member. Its handle is null for a given DID. */
    memberPreview: { did: string; handle: string | null } | null;
    limits: { maxName: number; maxDescription: number };
  }

  let { csrf, group, grantableHostIds, memberPreview, limits }: Props =
    $props();

  const base = $derived(`/admin/operators/${group.id}`);

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

{#snippet hidden(name: string, value: string)}
  <input type="hidden" {name} {value} />
{/snippet}

{#snippet recorded(verb: string, at: number, byDid: string | null)}
  <span>
    {verb}
    {formatTime(at)} by
    {#if byDid}<code>{byDid}</code>{:else}the shared password{/if}
  </span>
{/snippet}

<section class="admin-card" aria-labelledby="operator-group-heading">
  <h2 id="operator-group-heading">Name and description</h2>
  <p data-testid="operator-group-access">
    While the group has a PDS, its members can sign in here, see the status of
    its PDSes, manage the accounts on them, and create invite codes and admin
    keys for them. They can also delete accounts, set email addresses and
    passwords, and move an account between two PDSes of theirs.
  </p>
  <p class="muted">
    {@render recorded("Created", group.createdAt, group.createdByDid)}
  </p>
  <form
    method="post"
    action={`${base}/update`}
    class="admin-form"
    data-testid="operator-group-update"
  >
    {@render hidden("csrf", csrf)}
    <label for="operator-group-name">Name</label>
    <Input
      id="operator-group-name"
      name="name"
      type="text"
      value={group.name}
      required
      maxlength={limits.maxName}
      autocomplete="off"
    />
    <label for="operator-group-description">Description (optional)</label>
    <Textarea
      id="operator-group-description"
      name="description"
      rows={3}
      value={group.description ?? ""}
      maxlength={limits.maxDescription}
    />
    <div class="admin-form-actions">
      <Button type="submit">Save</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="operator-members-heading">
  <h2 id="operator-members-heading">Members ({group.members.length})</h2>
  {#if group.members.length === 0}
    <p class="muted">No members.</p>
  {:else}
    <ul class="settings-list" data-testid="operator-group-members">
      {#each group.members as member (member.did)}
        <li data-testid={`operator-member-${member.did}`}>
          <code>{member.did}</code>
          {@render recorded("Added", member.createdAt, member.addedByDid)}
          <form method="post" action={`${base}/members/remove`}>
            {@render hidden("csrf", csrf)}
            {@render hidden("did", member.did)}
            <button type="submit" aria-label={`Remove ${member.did}`}>
              Remove
            </button>
          </form>
        </li>
      {/each}
    </ul>
  {/if}

  {#if memberPreview}
    <div
      class="admin-banner admin-banner-info"
      data-testid="operator-member-preview"
    >
      <div>
        <strong>Confirm the new member</strong>
        <p>
          {#if memberPreview.handle}
            Handle <strong>{memberPreview.handle}</strong> resolves to
            <code>{memberPreview.did}</code>.
          {:else}
            <code>{memberPreview.did}</code>
          {/if}
        </p>
      </div>
      <div class="admin-banner-actions">
        <form method="post" action={`${base}/members/add`}>
          {@render hidden("csrf", csrf)}
          {@render hidden("did", memberPreview.did)}
          <Button type="submit">Confirm &amp; add member</Button>
        </form>
      </div>
    </div>
  {/if}

  <form
    method="post"
    action={`${base}/members/resolve`}
    class="admin-form"
    data-testid="operator-member-add"
  >
    {@render hidden("csrf", csrf)}
    <label for="operator-member-identifier">AT Protocol handle or DID</label>
    <Input
      id="operator-member-identifier"
      name="identifier"
      type="text"
      placeholder="bob.bsky.social or did:plc:..."
      required
      autocomplete="off"
      autocapitalize="none"
      spellcheck={false}
    />
    <div class="admin-form-actions">
      <Button type="submit">Add member</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="operator-grants-heading">
  <h2 id="operator-grants-heading">Granted PDSes ({group.hosts.length})</h2>
  {#if group.hosts.length === 0}
    <p class="muted">No PDS.</p>
  {:else}
    <ul class="settings-list" data-testid="operator-group-grants">
      {#each group.hosts as host (host.hostId)}
        <li data-testid={`operator-grant-${host.hostId}`}>
          <a href={`/admin/pds/${encodeURIComponent(host.hostId)}`}>
            {host.hostId}
          </a>
          {@render recorded("Granted", host.createdAt, host.grantedByDid)}
          <form method="post" action={`${base}/grants/remove`}>
            {@render hidden("csrf", csrf)}
            {@render hidden("hostId", host.hostId)}
            <button type="submit" aria-label={`Revoke ${host.hostId}`}>
              Revoke
            </button>
          </form>
        </li>
      {/each}
    </ul>
  {/if}

  {#if grantableHostIds.length > 0}
    <form
      method="post"
      action={`${base}/grants/add`}
      class="admin-form"
      data-testid="operator-grant-add"
    >
      {@render hidden("csrf", csrf)}
      <label for="operator-grant-host">PDS</label>
      <Select id="operator-grant-host" name="hostId">
        {#each grantableHostIds as hostId (hostId)}
          <option value={hostId}>{hostId}</option>
        {/each}
      </Select>
      <div class="admin-form-actions">
        <Button type="submit">Grant</Button>
      </div>
    </form>
  {:else}
    <p class="muted">There is no other PDS to grant.</p>
  {/if}
</section>

<section class="admin-card" aria-labelledby="operator-delete-heading">
  <h2 id="operator-delete-heading">Delete this group</h2>
  <p class="muted">
    This removes the group with its member list and its PDS grants, and revokes
    the admin keys that its members made for these PDSes. It changes no account
    and no PDS.
  </p>
  <form
    method="post"
    action={`${base}/delete`}
    class="admin-form"
    data-testid="operator-group-delete"
  >
    {@render hidden("csrf", csrf)}
    <div class="admin-checkbox-row">
      <Checkbox
        label={`Delete the group ${group.name}`}
        name="target"
        value={group.id}
        required
        style="min-height: 0; padding: 0;"
      />
    </div>
    <div class="admin-form-actions">
      <Button type="submit">Delete group</Button>
    </div>
  </form>
</section>
