<script lang="ts">
  import { ErrorMessage } from "@hypercerts-org/ui-svelte";
  import LearnMore from "../../ui/LearnMore.svelte";
  import type { HandleMode } from "../../accounts/handle-mode.js";

  interface Props {
    flow: string;
    csrf: string;
    error?: string;
    pendingArrival?: string;
    intro?: string;
    button?: string;
    /** The button's text while the account is being created. */
    busyLabel?: string;
    disabled?: boolean;
    handle?: {
      value: string;
      placeholder: string;
      readonly: boolean;
      suffix: string;
      hint: string;
      suggestions: string[] | null;
      /** `random` mode found no free handle: no field, just a way to retry. */
      unassigned?: boolean;
    };
    /** How the handle is chosen; `picker-with-random` adds a generate button. */
    handleMode?: HandleMode;
    /** Enables the live availability check; set only when the page carries the
     * nonce-gated script that uses it. */
    checkHandleUrl?: string;
    /** The "Learn more" text about handles, one paragraph per item. */
    learnMore?: string[];
    serversUnavailable?: boolean;
    invite?: { required: boolean; value: string; readonly: boolean } | null;
  }
  let {
    flow,
    csrf,
    error = "",
    pendingArrival = "",
    intro = "",
    button = "Create",
    busyLabel = "Creating…",
    disabled = false,
    handle,
    handleMode = "picker",
    checkHandleUrl,
    learnMore = [],
    serversUnavailable = false,
    invite = null,
  }: Props = $props();
  const describedBy = $derived(
    [handle?.hint ? "handle-help" : "", checkHandleUrl ? "handle-status" : ""]
      .filter(Boolean)
      .join(" "),
  );
</script>

{#if error}<ErrorMessage>{error}</ErrorMessage>{/if}
{#if pendingArrival}
  <p role="status">{pendingArrival}</p>
  <a href="/incoming" class="btn-primary">Review your incoming migration</a>
{:else if handle}
  <p class="subtitle">{intro}</p>
  <p>
    Have an account here? <a href="/recover/email">Set your account email</a>
  </p>
  <form method="post" action="/auth/account" class="signup-form">
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    {#if !handle.unassigned}
      <label for="handle">Handle</label>
      <div class="handle-row">
        <input
          id="handle"
          name="handle"
          type="text"
          placeholder={handle.placeholder}
          value={handle.value}
          readonly={handle.readonly}
          list={handle.suggestions ? "public-handles" : undefined}
          aria-describedby={describedBy || undefined}
          data-check-url={checkHandleUrl}
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          required
        />
        {#if handle.suffix}
          <span id="handle-suffix" class="handle-suffix">{handle.suffix}</span>
          <!-- The domain this page displays: the server accepts it only while
             it is still hosted, so a stale page cannot create another handle. -->
          <input
            type="hidden"
            name="handleDomain"
            value={handle.suffix.slice(1)}
          />
        {/if}
      </div>
      {#if checkHandleUrl}
        <p
          id="handle-status"
          class="status"
          role="status"
          aria-live="polite"
        ></p>
      {/if}
      {#if handle.hint}
        <small id="handle-help" class="handle-hint">{handle.hint}</small>
      {/if}
      {#if handle.suggestions}
        <datalist id="public-handles">
          {#each handle.suggestions as suggestion (suggestion)}
            <option value={suggestion}></option>
          {/each}
        </datalist>
      {/if}
      {#if handleMode === "picker-with-random" && !handle.readonly}
        <!-- Owned by the form below so that Enter in the handle field still
           creates the account instead of generating a handle. -->
        <button
          type="submit"
          class="btn-secondary"
          id="random-handle"
          form="generate-handle-form"
          data-busy-label="Generating…"
          {disabled}
        >
          Generate random handle
        </button>
      {/if}
    {/if}
    {#if serversUnavailable}
      <p role="status">
        No data server is currently available. Try again later.
      </p>
    {/if}
    {#if invite}
      <label for="inviteCode">
        Invite code{invite.required ? "" : " (optional)"}
      </label>
      <input
        id="inviteCode"
        name="inviteCode"
        type="text"
        value={invite.value}
        required={invite.required}
        readonly={invite.readonly}
      />
    {/if}
    <button
      type="submit"
      id="signup-submit"
      class="btn-primary"
      data-busy-label={busyLabel}
      disabled={disabled || serversUnavailable}
    >
      {button}
    </button>
  </form>
  {#if handleMode === "picker-with-random" && !handle.readonly}
    <form
      id="generate-handle-form"
      method="post"
      action="/auth/generate-handle"
    >
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="csrf" value={csrf} />
    </form>
  {/if}
  {#if learnMore.length}
    <LearnMore
      id="learn-handles"
      title="About handles"
      paragraphs={learnMore}
    />
  {/if}
{/if}
