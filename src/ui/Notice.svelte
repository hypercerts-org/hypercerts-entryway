<script lang="ts">
  import { Button, ErrorMessage } from "@hypercerts-org/ui-svelte";

  interface Link {
    href: string;
    label: string;
  }
  interface Props {
    /** The leading message: an error alert or a polite status. */
    message?: string;
    tone?: "alert" | "status";
    /** Supporting paragraphs. */
    details?: string[];
    /** The main way on, shown as a full-width action. */
    action?: Link | null;
    /** Further links below the action. */
    links?: Link[];
    /** A button for a page script to attach to (the page supplies its nonce). */
    scriptButton?: { id: string; label: string } | null;
    note?: string;
  }
  let {
    message = "",
    tone = "status",
    details = [],
    action = null,
    links = [],
    scriptButton = null,
    note = "",
  }: Props = $props();
</script>

{#if message}
  {#if tone === "alert"}<ErrorMessage>{message}</ErrorMessage>{:else}<p
      role="status"
    >
      {message}
    </p>{/if}
{/if}
{#each details as detail (detail)}<p>{detail}</p>{/each}
{#if action}<Button href={action.href} class="primary-action">
    {action.label}
  </Button>{/if}
{#if scriptButton}<Button
    id={scriptButton.id}
    type="button"
    class="primary-action"
  >
    {scriptButton.label}
  </Button>{/if}
{#if links.length}
  <ul class="notice-links">
    {#each links as link (link.href)}<li>
        <a href={link.href}>{link.label}</a>
      </li>{/each}
  </ul>
{/if}
{#if note}<p><small>{note}</small></p>{/if}
