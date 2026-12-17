<script lang="ts">
  import { Button, ErrorMessage, Input } from "@hypercerts-org/ui-svelte";

  interface Props {
    flow: string;
    csrf: string;
    shownEmail: string;
    changeEmail: string;
    error?: string;
    oauth: boolean;
    /** The live sign-in code policy (Admin settings `otpLength`, `otpCharset`). */
    otpLength?: number;
    otpCharset?: "numeric" | "alphanumeric";
  }
  let {
    flow,
    csrf,
    shownEmail,
    changeEmail,
    error = "",
    oauth,
    otpLength = 8,
    otpCharset = "numeric",
  }: Props = $props();
  const numeric = $derived(otpCharset === "numeric");
</script>

{#if error}
  <ErrorMessage id="otp-error" aria-live="polite">{error}</ErrorMessage>
{/if}
<p id="otp-help" role="status" aria-live="polite">
  Enter the code sent to <strong>{shownEmail}</strong>. Codes expire after ten
  minutes.
</p>
<form method="post" action="/auth/verify" class="code-form">
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <label for="otp">Sign-in code</label>
  {#if oauth}
    <div class="otp-cells" style={`--otp-length:${otpLength}`}>
      {#each Array.from({ length: otpLength }, (_, index) => index) as index (index)}<span
          class="otp-cell"
          aria-hidden="true"
        ></span>{/each}
      <input
        id="otp"
        name="otp"
        class="oauth-code"
        inputmode={numeric ? "numeric" : "text"}
        autocomplete="one-time-code"
        autocapitalize={numeric ? "off" : "characters"}
        spellcheck="false"
        pattern={numeric ? "[0-9]+" : "[A-Za-z0-9]+"}
        minlength={otpLength}
        maxlength={otpLength}
        data-otp-length={otpLength}
        data-otp-charset={otpCharset}
        aria-describedby={`${error ? "otp-error " : ""}otp-help`}
        required
      />
    </div>
  {:else}
    <Input
      id="otp"
      name="otp"
      inputmode={numeric ? "numeric" : "text"}
      autocomplete="one-time-code"
      autocapitalize={numeric ? "off" : "characters"}
      spellcheck="false"
      pattern={numeric ? "[0-9]+" : "[A-Za-z0-9]+"}
      minlength={otpLength}
      maxlength={otpLength}
      data-otp-length={otpLength}
      data-otp-charset={otpCharset}
      aria-describedby={`${error ? "otp-error " : ""}otp-help`}
      required
    />
  {/if}
  <Button class="primary-action" type="submit">Verify code</Button>
</form>
<div
  class="code-actions"
  data-par-heartbeat={oauth ? "" : undefined}
  data-ping-url={oauth
    ? `/auth/ping?flow=${encodeURIComponent(flow)}`
    : undefined}
>
  <form
    method="post"
    action="/auth/resend"
    data-par-live={oauth ? "" : undefined}
  >
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <Button variant="ghost" class="secondary-action" type="submit">
      Send a new code
    </Button>
  </form>
  <p class="muted" data-par-live={oauth ? "" : undefined}>
    Wait five seconds between code requests. Each email address has a ten-minute
    request limit.
  </p>
  <form
    method="post"
    action="/auth/email"
    data-par-live={oauth ? "" : undefined}
  >
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <label for="change-email">Use a different email address</label>
    <Input
      id="change-email"
      name="email"
      type="email"
      autocomplete="email"
      value={changeEmail}
      required
    />
    <Button variant="ghost" class="secondary-action" type="submit">
      Change email and send a new code
    </Button>
  </form>
  {#if oauth}
    <!-- The heartbeat script fills this alert and reveals the form below when the sign-in can no longer finish. -->
    <p id="par-expired-message" role="alert"></p>
    <form id="par-expired-form" method="post" action="/auth/abort" hidden>
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="csrf" value={csrf} />
      <Button type="submit" class="primary-action">Start over</Button>
    </form>
  {/if}
</div>
