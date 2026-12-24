<script lang="ts">
  import {
    Button,
    Input,
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
    Textarea,
  } from "@hypercerts-org/ui-svelte";
  import type { OperatorGroupSummary } from "./types.js";

  interface Props {
    csrf: string;
    groups: OperatorGroupSummary[];
    limits: { maxName: number; maxDescription: number };
  }

  let { csrf, groups, limits }: Props = $props();
</script>

<section class="admin-card" aria-labelledby="operator-groups-heading">
  <h2 id="operator-groups-heading">Operator groups ({groups.length})</h2>
  <p class="muted">
    A group names the people who operate a set of PDSes. Members can sign in
    here and see the status of those PDSes, manage the accounts on them, also
    delete accounts, and create invite codes and admin keys for them.
  </p>
  {#if groups.length === 0}
    <p class="muted" data-testid="operator-groups-empty">No groups.</p>
  {:else}
    <Table
      caption="Operator groups by name"
      data-testid="operator-groups-table"
    >
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Members</TableHead>
          <TableHead>PDSes</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {#each groups as group (group.id)}
          <TableRow data-testid={`operator-group-${group.id}`}>
            <TableCell>
              <a href={`/admin/operators/${group.id}`}>{group.name}</a>
            </TableCell>
            <TableCell>{group.members}</TableCell>
            <TableCell>{group.hosts}</TableCell>
          </TableRow>
        {/each}
      </TableBody>
    </Table>
  {/if}
</section>

<section class="admin-card" aria-labelledby="operator-group-create-heading">
  <h2 id="operator-group-create-heading">Create a group</h2>
  <form
    method="post"
    action="/admin/operators/create"
    class="admin-form"
    data-testid="operator-group-create"
  >
    <input type="hidden" name="csrf" value={csrf} />
    <label for="operator-group-name">Name</label>
    <Input
      id="operator-group-name"
      name="name"
      type="text"
      required
      maxlength={limits.maxName}
      autocomplete="off"
    />
    <label for="operator-group-description">Description (optional)</label>
    <Textarea
      id="operator-group-description"
      name="description"
      rows={3}
      maxlength={limits.maxDescription}
    />
    <div class="admin-form-actions">
      <Button type="submit">Create group</Button>
    </div>
  </form>
</section>
