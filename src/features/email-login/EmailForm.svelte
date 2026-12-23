<script lang="ts">
  import LearnMore from "../../ui/LearnMore.svelte";
  import { ATMOSPHERE_IDS as ids } from "./atmosphere-handoff.js";

  interface Props {
    flow: string;
    csrf: string;
    email?: string;
    /** "Continue to X": the application an authorization flow signs in to. */
    continueTo?: string;
    /** The client declared a safe hand-off URL, so offer handle sign-in. */
    atmosphereHandoff?: { enabled: boolean };
  }
  let {
    flow,
    csrf,
    email = "",
    continueTo,
    atmosphereHandoff,
  }: Props = $props();
</script>

{#if continueTo}
  <p class="subtitle sign-in-subtitle">
    Continue to <strong>{continueTo}</strong>
  </p>
{/if}
<form
  method="post"
  action="/auth/email"
  id={ids.emailForm}
  class="sign-in-form"
>
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <div class="field">
    <label for={ids.emailInput}>Email</label>
    <input
      id={ids.emailInput}
      name="email"
      type="email"
      autocomplete="email"
      placeholder="you@example.com"
      value={email}
      required
    />
  </div>
  <div class="email-typo-status" role="status" aria-live="polite">
    <div class="email-typo" data-email-typo="banner" hidden>
      <p>
        Did you mean <strong data-email-typo="suggestion"></strong>?
      </p>
      <div class="email-typo-actions">
        <button type="button" data-email-typo="accept">Yes, fix it</button>
        <button type="button" data-email-typo="dismiss">
          No, keep what I typed
        </button>
      </div>
    </div>
  </div>
  <button type="submit" class="btn-primary" data-busy-label="Sending…">
    Continue
  </button>
</form>
{#if atmosphereHandoff?.enabled}
  <!-- Everything here works without scripting: the handle form is visible and
       the toggle is hidden. The page script hides the handle form, reveals the
       toggle and switches between the two modes. -->
  <p class="divider auth-divider" id={ids.divider}><span>or</span></p>
  <form
    method="post"
    action="/auth/atmosphere-handoff"
    id={ids.handleForm}
    class="sign-in-form"
  >
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <div class="field">
      <label for={ids.handleInput}>Atmosphere handle</label>
      <input
        id={ids.handleInput}
        name="handle"
        type="text"
        autocomplete="username"
        autocapitalize="none"
        spellcheck="false"
        placeholder="you.bsky.social"
        required
      />
    </div>
    <button type="submit" class="btn-primary" data-busy-label="Signing in…">
      Sign in
    </button>
  </form>
  <button
    type="button"
    class="btn-social btn-atproto atmosphere-toggle"
    id={ids.toggle}
    aria-controls={`${ids.emailForm} ${ids.handleForm}`}
    hidden
  >
    <svg
      class="btn-atproto-icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="#527FF1"
        d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10h5v-2h-5c-4.34 0-8-3.66-8-8s3.66-8 8-8 8 3.66 8 8v1.43c0 .79-.71 1.57-1.5 1.57s-1.5-.78-1.5-1.57V12c0-2.76-2.24-5-5-5s-5 2.24-5 5 2.24 5 5 5c1.38 0 2.64-.56 3.54-1.47.65.89 1.77 1.47 2.96 1.47 1.97 0 3.5-1.6 3.5-3.57V12c0-5.52-4.48-10-10-10zm0 13c-1.66 0-3-1.34-3-3s1.34-3 3-3 3 1.34 3 3-1.34 3-3 3z"
      />
    </svg>
    <svg
      class="btn-atproto-email-icon"
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </svg>
    <span class="btn-atproto-label">Sign in with Atmosphere</span>
  </button>
{/if}
<LearnMore
  id="sign-in-learn-more"
  title="About signing in"
  paragraphs={[
    "Enter your email address and we will send you a one-time code. No password is needed.",
    "The code expires after ten minutes. If it does not arrive, check your spam folder or request a new one.",
  ]}
/>
<a href="/recover" class="recovery-link">Can't sign in?</a>
