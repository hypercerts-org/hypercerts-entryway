<script lang="ts">
  import {
    AppWindow,
    Atom,
    BadgeCheck,
    BadgeQuestionMark,
    BookOpen,
    Check,
    CircleQuestionMark,
    Hand,
    IdCard,
    Mail,
    MessageCircleMore,
    OctagonExclamationPoint,
    TriangleExclamationPoint,
    User,
    Users,
  } from "@lucide/svelte";
  import LearnMore from "../../ui/LearnMore.svelte";
  import { clientAddress } from "./client-address.js";
  import type {
    Inline,
    PermissionIcon,
    PermissionRow,
    PermissionTable,
    SpaceAccessBadge,
  } from "./permissions.js";

  interface ClientDisplay {
    /** The client ID, printed in full as an address on the page. */
    id: string;
    /** How the application is named on this screen. */
    name: Inline;
    /** The client's own terms, linked only when they are https URLs. */
    termsUrl?: string;
    policyUrl?: string;
  }
  interface Props {
    flow: string;
    csrf: string;
    /** The account's DID, named in the technical details. */
    did?: string;
    /** The account as the page names it: `@handle`, or its DID without one. */
    handle?: string;
    client?: ClientDisplay;
    /** The requested scopes, verbatim, for the technical details. */
    scope?: string;
    /** One row per permission the request asks for. */
    rows?: readonly PermissionRow[];
    /** The checkbox that acknowledges dangerous access; absent when none is asked for. */
    acknowledge?: { name: string; value: string; label: string };
    /** Posts the hidden fields to this address to choose another account. */
    backAction?: string;
    /** A refusal of the last post, shown above the buttons. */
    error?: string;
  }
  let {
    flow,
    csrf,
    did = "",
    handle = "",
    client = { id: "", name: [] },
    scope = "",
    rows = [],
    acknowledge,
    backAction,
    error = "",
  }: Props = $props();

  // The client ID as the page prints it: parsed, so every part is ASCII.
  const address = $derived(clientAddress(client.id));

  // The row's title as plain words, for an accessible name.
  const plain = (inline: Inline) => inline.map((part) => part.text).join("");

  // The Bluesky mark of the reference's Bluesky row, drawn like a lucide icon.
  // Path from bluesky-social/social-app's Logo (as the reference cites).
  const BUTTERFLY =
    "M6.335 4.212c2.293 1.76 4.76 5.327 5.665 7.241.906-1.914 3.372-5.482 5.665-7.241C19.319 2.942 22 1.96 22 5.086c0 .624-.35 5.244-.556 5.994-.713 2.608-3.315 3.273-5.629 2.87 4.045.704 5.074 3.035 2.852 5.366-4.22 4.426-6.066-1.111-6.54-2.53-.086-.26-.126-.382-.127-.278 0-.104-.041.018-.128.278-.473 1.419-2.318 6.956-6.539 2.53-2.222-2.331-1.193-4.662 2.852-5.366-2.314.403-4.916-.262-5.63-2.87C2.35 10.33 2 5.71 2 5.086c0-3.126 2.68-2.144 4.335-.874Z";

  const ICONS = {
    email: Mail,
    identity: IdCard,
    account: User,
    chat: MessageCircleMore,
    atom: Atom,
    moderation: Hand,
    repository: BookOpen,
    authenticate: BadgeCheck,
    spaces: Users,
    other: BadgeQuestionMark,
  } satisfies Record<Exclude<PermissionIcon, "bluesky">, unknown>;

  const BADGES: Record<SpaceAccessBadge, string> = {
    read: "Read",
    "read-own": "Read own data",
    write: "Write",
    manage: "Manage",
    none: "No access",
  };

  // Only `atproto` asks for nothing beyond sign-in.
  const identifyOnly = $derived(!scope || scope === "atproto");
  const hasDetails = (row: PermissionRow) =>
    Boolean(row.detail || row.tables?.length || row.spaces?.length);
</script>

{#snippet rich(inline: Inline)}
  {#each inline as part, index (index)}
    {#if part.bold}<b title={part.title}>{part.text}</b>
    {:else if part.code}<code title={part.title}>{part.text}</code>
    {:else if part.danger}<b class="permission-danger" title={part.title}>
        {part.text}
      </b>
    {:else if part.faded}<span class="permission-faded">{part.text}</span>
    {:else}{part.text}{/if}
  {/each}
{/snippet}

{#snippet table(table: PermissionTable)}
  <!-- The Create/Update/Delete columns of a data table are centered; the two
       columns of the method table are not. -->
  <table
    class="permission-table"
    data-checks={table.head.length > 2 ? "" : undefined}
  >
    <thead>
      <tr>
        {#each table.head as heading, index (index)}
          <th>
            {#if heading}{@render rich(heading)}{/if}
          </th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each table.rows as cells, index (index)}
        <tr>
          {#each cells as item, column (column)}
            {#if item.kind === "text"}
              <td colspan={item.span}>{@render rich(item.text)}</td>
            {:else if item.kind === "check"}
              <td class="permission-check" data-column={column}>
                <Check size={12} />
              </td>
            {:else}
              <td data-column={column}></td>
            {/if}
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

{#snippet clientAddressText()}
  {address.scheme}{#if address.host}<b>{address.host}</b>{/if}{address.rest}
{/snippet}

{#snippet details(row: PermissionRow, id: string)}
  <div {id} popover class="permission-detail">
    <button
      type="button"
      class="permission-detail-close"
      popovertarget={id}
      popovertargetaction="hide"
    >
      Close
    </button>
    {#if row.detail}<p>{@render rich(row.detail)}</p>{/if}
    {#if row.authorityDid}
      <p class="permission-detail-did">DID: <code>{row.authorityDid}</code></p>
    {/if}
    {#each row.tables ?? [] as item, index (index)}{@render table(item)}{/each}
    {#if row.spaces?.length}
      <div class="permission-spaces">
        {#each row.spaces as space, index (index)}
          <div class="permission-space">
            <span class="permission-space-label">
              {@render rich(space.label)}
            </span>
            {#if space.authorityDid}
              <p class="permission-detail-did">
                DID: <code>{space.authorityDid}</code>
              </p>
            {/if}
            {#each space.manage as line, index (index)}
              <p class="permission-space-note">{@render rich(line)}</p>
            {/each}
            {#if space.readOwnOnly}<p class="permission-space-note">
                Read only your own data.
              </p>{/if}
            {#if space.note === "read-only"}<p class="permission-space-note">
                Read-only access.
              </p>
            {:else if space.note === "none"}<p class="permission-space-note">
                No access.
              </p>{/if}
            {#if space.writes}{@render table(space.writes)}{/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<p class="subtitle consent-subtitle">
  Grant access to your account:
  <span class="consent-account">{handle}</span>
</p>

<form method="post" action="/auth/consent" class="consent-form">
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <input type="hidden" name="did" value={did} />

  <!-- The application, named as client-name.ts decides. -->
  <div class="permission-row consent-app">
    <span class="permission-disc" data-level="default" aria-hidden="true">
      <AppWindow size={18} />
    </span>
    <div class="permission-text">
      <h3 class="permission-title">{@render rich(client.name)}</h3>
      <p class="permission-description">
        {identifyOnly
          ? "wants to uniquely identify you through your account"
          : "wants to access your account"}
      </p>
      <p class="consent-address">
        Application address:
        <code>{@render clientAddressText()}</code>
      </p>
    </div>
    <button
      type="button"
      class="permission-detail-trigger"
      popovertarget="consent-details"
      aria-label="Technical details"
    >
      <CircleQuestionMark size={16} />
    </button>
  </div>
  <div id="consent-details" popover class="permission-detail">
    <button
      type="button"
      class="permission-detail-close"
      popovertarget="consent-details"
      popovertargetaction="hide"
    >
      Close
    </button>
    <p>This application identifies itself as:</p>
    <pre>{@render clientAddressText()}</pre>
    <p>Your account:</p>
    <pre>{did}</pre>
    {#if scope}
      <p>
        This application is requesting the following permissions (scopes) to
        access your account:
      </p>
      <pre>{scope}</pre>
    {/if}
  </div>

  {#if rows.length}
    <div class="permission-list" role="list">
      {#each rows as row, index (index)}
        <div class="permission-row" role="listitem">
          <span
            class="permission-disc"
            data-level={row.level}
            aria-hidden="true"
          >
            {#if row.icon === "bluesky"}
              <svg
                class="permission-butterfly"
                viewBox="0 0 24 24"
                focusable="false"
              >
                <path
                  fill="currentColor"
                  fill-rule="evenodd"
                  clip-rule="evenodd"
                  d={BUTTERFLY}
                />
              </svg>
            {:else}
              {@const Icon = ICONS[row.icon as keyof typeof ICONS]}
              <Icon size={18} />
            {/if}
          </span>
          <div class="permission-text">
            <h3 class="permission-title">{@render rich(row.title)}</h3>
            {#if row.description}
              <p class="permission-description">
                {@render rich(row.description)}
              </p>
            {/if}
            {#if row.summary?.length}
              <div class="permission-summary">
                {#each row.summary as line, index (index)}
                  <span class="permission-summary-line">
                    <span class="permission-summary-label">
                      {@render rich(line.label)}
                    </span>
                    {#each line.badges as badge (badge)}
                      <span class="permission-badge" data-badge={badge}>
                        {BADGES[badge]}
                      </span>
                    {/each}
                  </span>
                {/each}
              </div>
            {/if}
            {#if row.level !== "default" && row.warning}
              <p class="permission-warning" data-level={row.level}>
                {#if row.level === "danger"}<OctagonExclamationPoint
                    size={14}
                  />
                {:else}<TriangleExclamationPoint size={14} />{/if}
                <span>{@render rich(row.warning)}</span>
              </p>
            {/if}
          </div>
          {#if row.emailSwitch}
            <!-- A checked box shares the email. The hidden marker tells the
                 server this page offered the choice, so an older page without
                 it keeps every requested scope. -->
            <input type="hidden" name="scope-email" value="offer" />
            <input
              type="checkbox"
              class="permission-switch"
              role="switch"
              name={row.emailSwitch.name}
              value="share"
              aria-label={row.emailSwitch.label}
              checked
            />
          {/if}
          {#if hasDetails(row)}
            {@const id = `permission-detail-${index}`}
            <button
              type="button"
              class="permission-detail-trigger"
              popovertarget={id}
              aria-label={`Expand details: ${plain(row.title)}`}
            >
              <CircleQuestionMark size={16} />
            </button>
          {/if}
        </div>
        {#if hasDetails(row)}
          {@render details(row, `permission-detail-${index}`)}
        {/if}
      {/each}
    </div>
  {/if}

  {#if acknowledge}
    <label class="consent-acknowledge">
      <input
        type="checkbox"
        name={acknowledge.name}
        value={acknowledge.value}
        required
      />
      <span>{acknowledge.label}</span>
    </label>
  {/if}

  <p class="consent-terms">
    Subject to the app's
    {#if client.termsUrl}
      <a href={client.termsUrl} rel="nofollow noopener" target="_blank">
        terms of service
      </a>
    {:else}terms of service{/if}
    and
    {#if client.policyUrl}
      <a href={client.policyUrl} rel="nofollow noopener" target="_blank">
        privacy policy
      </a>
    {:else}privacy policy{/if}.
  </p>

  {#if error}
    <div class="flash-msg error consent-error" role="alert">{error}</div>
  {/if}
  <div class="consent-buttons">
    <button
      type="submit"
      class="btn-primary"
      name="decision"
      value="approve"
      data-busy-label="Authorizing…"
    >
      Authorize
    </button>
    <button
      type="submit"
      class="btn-secondary consent-secondary"
      name="decision"
      value="deny"
      formnovalidate
      data-busy-label="Denying…"
    >
      Deny access
    </button>
    {#if backAction}
      <button
        type="submit"
        class="btn-secondary consent-secondary"
        formaction={backAction}
        formnovalidate
      >
        Back
      </button>
    {/if}
  </div>
</form>

<LearnMore
  id="consent-learn-more"
  title="About authorizing an application"
  paragraphs={[
    "Authorizing lets the application act on your behalf, but only within the permissions listed above. It never receives your password.",
    "You can review or end this access at any time under Apps in your account settings.",
  ]}
/>
