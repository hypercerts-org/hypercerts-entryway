<script lang="ts">
  import LearnMore from "../../ui/LearnMore.svelte";

  interface Props {
    flow: string;
    csrf: string;
    /** The address the code went to, always masked. */
    shownEmail: string;
    /** Why the last code was refused. */
    error?: string;
    /** A new code was just sent, so earlier ones no longer work. */
    sent?: boolean;
    /** The page belongs to an authorization, whose request the heartbeat keeps alive. */
    oauth: boolean;
    /** The live sign-in code policy (Admin settings `otpLength`, `otpCharset`). */
    otpLength?: number;
    otpCharset?: "numeric" | "alphanumeric";
  }
  let {
    flow,
    csrf,
    shownEmail,
    error = "",
    sent = false,
    oauth,
    otpLength = 8,
    otpCharset = "numeric",
  }: Props = $props();
  const numeric = $derived(otpCharset === "numeric");
  // "an" before eight and eleven, whose number words start with a vowel.
  const article = $derived(/^(8|11|18)$/.test(String(otpLength)) ? "an" : "a");
  const sentence = $derived(
    `We sent ${article} ${otpLength}-${numeric ? "digit" : "character"} code to`,
  );
</script>

<p class="subtitle code-subtitle" id="otp-help">
  {sentence}
  <strong>{shownEmail}</strong>
</p>
<form method="post" action="/auth/verify" class="code-form">
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <!-- One native input keeps autofill, paste and the accessible name; the
       stylesheet draws one box per character under it. -->
  <label class="code-boxes-label" for="otp">Sign-in code</label>
  <!-- The first box's placeholder is the input's own, so it goes as soon as
       the code starts; the others are drawn by the stylesheet. -->
  <div
    class="otp-boxes otp-cells code-boxes"
    style={`--otp-length:${otpLength}`}
  >
    {#each Array.from({ length: otpLength }, (_, index) => index) as index (index)}<span
        class="otp-box otp-cell"
        aria-hidden="true"
      >
        {#if index > 0}<span class="otp-placeholder">
            {numeric ? "0" : "A"}
          </span>{/if}
      </span>{/each}
    <input
      id="otp"
      name="otp"
      class="oauth-code"
      inputmode={numeric ? "numeric" : "text"}
      autocomplete="one-time-code"
      data-1p-ignore
      placeholder={numeric ? "0" : "A"}
      autocapitalize={numeric ? "off" : "characters"}
      spellcheck="false"
      pattern={numeric ? "[0-9]+" : "[A-Za-z0-9]+"}
      minlength={otpLength}
      maxlength={otpLength}
      data-otp-length={otpLength}
      data-otp-charset={otpCharset}
      aria-describedby="otp-help{error ? ' otp-error' : ''}"
      aria-invalid={error ? "true" : undefined}
      required
    />
  </div>
  {#if error}
    <div class="flash-msg error" id="otp-error" role="alert">{error}</div>
  {:else if sent}
    <div class="flash-msg success" role="status">
      Sent! Make sure to use the new code; earlier ones no longer work. It may
      be in your spam folder.
    </div>
  {/if}
  <button type="submit" class="btn-primary" data-busy-label="Verifying…">
    Verify
  </button>
</form>
<div
  class="otp-actions"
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
    <button type="submit" class="btn-secondary" data-busy-label="Sending…">
      Send a new code
    </button>
  </form>
  <form
    method="post"
    action="/auth/another-account"
    data-par-live={oauth ? "" : undefined}
  >
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <button type="submit" class="btn-secondary">Use a different email</button>
  </form>
  {#if oauth}
    <!-- The heartbeat script fills this alert and reveals the form below when the sign-in can no longer finish. -->
    <p id="par-expired-message" role="alert"></p>
    <form id="par-expired-form" method="post" action="/auth/abort" hidden>
      <input type="hidden" name="flow" value={flow} />
      <input type="hidden" name="csrf" value={csrf} />
      <button type="submit" class="btn-primary">Start over</button>
    </form>
  {/if}
</div>
<a href="/recover" class="recovery-link">Recover with backup email</a>
<LearnMore
  id="code-learn-more"
  title="About your sign-in code"
  paragraphs={[
    "The code is in the email we just sent you. It expires after ten minutes and works once.",
    "A new code makes earlier ones invalid. If the email does not arrive, check your spam folder.",
  ]}
/>
