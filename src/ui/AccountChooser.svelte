<script lang="ts">
  import { Avatar } from "@hypercerts-org/ui-svelte";
  import { AtSign, ChevronRight, User } from "@lucide/svelte";
  import LearnMore from "./LearnMore.svelte";

  interface Account {
    did: string;
    handle?: string | null;
    status?: string | null;
    /** The account's email, full or masked as the caller decides to show it. */
    email?: string | null;
    /** A line under the email, such as why a fresh code is needed. */
    note?: string | null;
  }
  interface Props {
    accounts: Account[];
    action: string;
    fields: { name: string; value: string }[];
    prompt: string;
    /** Posts the hidden fields to this address instead of choosing an account. */
    anotherEmailAction?: string;
    /** Posts the hidden fields to this address to leave without choosing. */
    cancelAction?: string;
    /** Starts each row's accessible name; the handle or DID follows. */
    verb?: "Sign in as" | "Manage";
    /** A "Learn more" popover under the rows, with these paragraphs. The account console passes none. */
    learnMore?: string[];
  }
  let {
    accounts,
    action,
    fields,
    prompt,
    anotherEmailAction,
    cancelAction,
    verb = "Sign in as",
    learnMore,
  }: Props = $props();
  // The handle names the row; the DID stands in only when there is none.
  const name = (account: Account) =>
    account.handle ? `@${account.handle}` : account.did;
  const details = (account: Account) =>
    [
      account.status && account.status !== "active" ? account.status : "",
      account.note ?? "",
    ]
      .filter(Boolean)
      .join(", ");
  const label = (account: Account) =>
    `${verb} ${name(account)}${details(account) ? `, ${details(account)}` : ""}`;
</script>

<!-- One form, as the reference picker: a row per account posts `did` to
     `action`; "Another account" and "Cancel" post the same hidden fields to
     their own addresses. The media shows the avatar unless the sign-in
     stylesheet is loaded, which shows the placeholder disc instead. -->
<p class="chooser-prompt" role="status">{prompt}</p>
<form method="post" {action} class="account-chooser">
  {#each fields as field (field.name)}
    <input type="hidden" name={field.name} value={field.value} />
  {/each}
  {#each accounts as account (account.did)}
    <button
      type="submit"
      class="account-choice account-row"
      name="did"
      value={account.did}
      aria-label={label(account)}
    >
      <span class="account-row-media">
        <Avatar name={account.handle ?? account.did} size="sm" />
        <User class="account-row-icon" />
      </span>
      <span class="account-choice-details account-row-text">
        <strong class={account.handle ? "account-row-handle" : ""}>
          {account.handle ?? account.did}
        </strong>
        {#if account.email}<span class="account-row-email">
            {account.email}
          </span>{/if}
        <!-- On sign-in the handle names the row, so the DID is hidden, and with
            it an ordinary "active"; any other status stays visible. The account
            console shows all of it. -->
        {#if account.handle && account.status && account.status !== "active"}
          <small class="account-row-status">
            <span class="account-row-redundant">{account.did} ·</span>
            {account.status}
          </small>
        {:else}
          <small class={account.handle ? "account-row-redundant" : ""}>
            {account.did}{account.status ? ` · ${account.status}` : ""}
          </small>
        {/if}
        {#if account.note}<span class="account-row-note">
            {account.note}
          </span>{/if}
      </span>
      <span class="account-row-chevron"><ChevronRight size={20} /></span>
    </button>
  {/each}
  {#if anotherEmailAction}
    <button
      type="submit"
      class="account-choice account-row another-account-choice"
      formaction={anotherEmailAction}
    >
      <span class="account-row-media account-row-media-disc">
        <AtSign class="account-row-icon" />
      </span>
      <span class="account-choice-details account-row-text">
        <strong>Another account</strong>
      </span>
      <span class="account-row-chevron"><ChevronRight size={20} /></span>
    </button>
  {/if}
  {#if cancelAction}
    <button
      type="submit"
      class="btn-secondary chooser-cancel"
      formaction={cancelAction}
    >
      Cancel
    </button>
  {/if}
</form>
{#if learnMore?.length}
  <LearnMore id="chooser-learn-more" paragraphs={learnMore} />
{/if}
