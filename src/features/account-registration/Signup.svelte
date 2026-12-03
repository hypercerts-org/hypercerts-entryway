<script lang="ts">
  import {
    Button,
    ErrorMessage,
    Input,
    Select,
  } from "@hypercerts-org/ui-svelte";

  interface Server {
    id: string;
    url?: string;
    selected: boolean;
  }
  interface Props {
    flow: string;
    csrf: string;
    error?: string;
    pendingArrival?: string;
    intro?: string;
    button?: string;
    disabled?: boolean;
    handle?: {
      value: string;
      placeholder: string;
      readonly: boolean;
      suffix: string;
      hint: string;
      suggestions: string[] | null;
    };
    servers?: Server[];
    serverLocked?: boolean;
    chooseServer?: boolean;
    serversUnavailable?: boolean;
    invite?: { required: boolean; value: string; readonly: boolean } | null;
  }
  let {
    flow,
    csrf,
    error = "",
    pendingArrival = "",
    intro = "",
    button = "Create account",
    disabled = false,
    handle,
    servers = [],
    serverLocked = false,
    chooseServer = false,
    serversUnavailable = false,
    invite = null,
  }: Props = $props();
</script>

{#if error}<ErrorMessage>{error}</ErrorMessage>{/if}
{#if pendingArrival}
  <p role="status">{pendingArrival}</p>
  <Button href="/incoming" class="primary-action">
    Review your incoming migration
  </Button>
{:else if handle}
  <p class="signup-intro">{intro}</p>
  <form method="post" action="/auth/account" class="signup-form">
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <label for="handle">Handle</label>
    <div class="handle-field">
      <Input
        id="handle"
        name="handle"
        placeholder={handle.placeholder}
        value={handle.value}
        readonly={handle.readonly}
        list={handle.suggestions ? "public-handles" : undefined}
        aria-describedby="handle-help"
        required
      />
      {#if handle.suffix}<span id="handle-suffix">{handle.suffix}</span>{/if}
    </div>
    {#if handle.suggestions}
      <datalist id="public-handles">
        {#each handle.suggestions as suggestion (suggestion)}
          <option value={suggestion}></option>
        {/each}
      </datalist>
    {/if}
    <small id="handle-help">{handle.hint}</small>
    <label for="pdsId">Personal data server</label>
    <Select
      id="pdsId"
      name="pdsId"
      required
      disabled={serverLocked || serversUnavailable}
    >
      {#if chooseServer}
        <option value="" selected disabled>Choose a data server</option>
      {/if}
      {#each servers as server (server.id)}
        <option value={server.id} selected={server.selected}>
          {server.id}{server.url ? ` — ${server.url}` : ""}
        </option>
      {/each}
    </Select>
    {#if serversUnavailable}
      <p role="status">
        No data server is currently available. Try again later.
      </p>
    {/if}
    {#if invite}
      <label for="inviteCode">
        Invite code{invite.required ? "" : " (optional)"}
      </label>
      <Input
        id="inviteCode"
        name="inviteCode"
        value={invite.value}
        required={invite.required}
        readonly={invite.readonly}
      />
    {/if}
    <Button
      type="submit"
      class="primary-action"
      disabled={disabled || serversUnavailable}
    >
      {button}
    </Button>
  </form>
{/if}
