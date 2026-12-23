<script lang="ts">
  let {
    step,
    csrf,
    identifier = "",
    email = "",
    challengeId = "",
    changed = false,
    error = "",
    wrongCode = false,
    otpLength = 8,
    otpCharset = "numeric",
  }: {
    step: "form" | "code" | "done";
    csrf: string;
    identifier?: string;
    email?: string;
    challengeId?: string;
    /** On `done`: the address was replaced, rather than the one on file confirmed. */
    changed?: boolean;
    error?: string;
    /** The refusal is about the code itself, not the account or the address. */
    wrongCode?: boolean;
    /** The code's shape; the page supplies the fixed account-proof policy. */
    otpLength?: number;
    otpCharset?: "numeric" | "alphanumeric";
  } = $props();
  const numeric = $derived(otpCharset === "numeric");
</script>

{#if error}
  <p role="alert" id="set-email-error">{error}</p>
{/if}
{#if step === "form"}
  <p>
    Use this if your account's email was never confirmed, for example because
    the account was moved here with a wrong address.
  </p>
  <form method="post" action="/recover/email/start">
    <input type="hidden" name="csrf" value={csrf} /><label>
      Handle or DID<input
        name="identifier"
        type="text"
        autocomplete="username"
        autocapitalize="none"
        spellcheck="false"
        maxlength="320"
        value={identifier}
        required
      />
    </label><label>
      Main password<input
        name="password"
        type="password"
        autocomplete="current-password"
        aria-describedby="set-email-password-hint"
        maxlength="512"
        required
      />
    </label>
    <p id="set-email-password-hint">An app password does not work here.</p>
    <label>
      Email address to use<input
        name="email"
        type="email"
        autocomplete="email"
        aria-describedby="set-email-address-hint"
        maxlength="320"
        value={email}
        required
      />
    </label>
    <p id="set-email-address-hint">
      It can be the address already on the account.
    </p>
    <button type="submit">Send code</button>
  </form>
  <a href="/login">Return to sign in</a>
{:else if step === "code"}
  <p style="overflow-wrap: anywhere">
    We sent a code to <strong>{email}</strong>. Enter it to set this address. If
    it is a new address, apps are signed out and app passwords are removed.
  </p>
  <form method="post" action="/recover/email/confirm">
    <input type="hidden" name="csrf" value={csrf} /><input
      type="hidden"
      name="challengeId"
      value={challengeId}
    /><input type="hidden" name="email" value={email} /><label>
      Verification code<input
        name="token"
        type="text"
        inputmode={numeric ? "numeric" : "text"}
        autocomplete="one-time-code"
        autocapitalize={numeric ? "off" : "characters"}
        spellcheck="false"
        pattern={numeric ? "[0-9]+" : "[A-Za-z0-9]+"}
        minlength={otpLength}
        maxlength={otpLength}
        data-otp-length={otpLength}
        data-otp-charset={otpCharset}
        aria-describedby={error ? "set-email-error" : undefined}
        aria-invalid={wrongCode ? "true" : undefined}
        required
      />
    </label><button type="submit">Set email</button>
  </form>
  <a href="/recover/email">Start again</a>
{:else}
  {#if changed}
    <p style="overflow-wrap: anywhere">
      You now sign in with {email}. Apps were signed out and app passwords were
      removed.
    </p>
  {:else}
    <p style="overflow-wrap: anywhere">
      {email} is confirmed. You can now sign in with it.
    </p>
  {/if}
  <p>
    This page relies on your main password. If you signed in to an app through a
    PDS (the server that hosts your account) you no longer trust, change your
    password in account settings.
  </p>
  <a href="/login">Sign in</a>
{/if}
