<script lang="ts">
  import { Button, Input } from "@hypercerts-org/ui-svelte";
  import { ATMOSPHERE_IDS as ids } from "./atmosphere-handoff.js";

  interface Props {
    flow: string;
    csrf: string;
    email?: string;
    /** The client declared a safe hand-off URL, so offer handle sign-in. */
    atmosphereHandoff?: { enabled: boolean };
  }
  let { flow, csrf, email = "", atmosphereHandoff }: Props = $props();
</script>

<form method="post" action="/auth/email" id={ids.emailForm}>
  <input type="hidden" name="flow" value={flow} />
  <input type="hidden" name="csrf" value={csrf} />
  <label for={ids.emailInput}>Email address</label>
  <Input
    id={ids.emailInput}
    name="email"
    type="email"
    autocomplete="email"
    value={email}
    required
  />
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
  <Button class="primary-action" type="submit">Send sign-in code</Button>
</form>
{#if atmosphereHandoff?.enabled}
  <!-- Everything here works without scripting: the handle form is visible and
       the toggle is hidden. The page script hides the handle form, reveals the
       toggle and switches between the two modes. -->
  <p class="auth-divider" id={ids.divider}>or</p>
  <form method="post" action="/auth/atmosphere-handoff" id={ids.handleForm}>
    <input type="hidden" name="flow" value={flow} />
    <input type="hidden" name="csrf" value={csrf} />
    <label for={ids.handleInput}>Atmosphere handle</label>
    <Input
      id={ids.handleInput}
      name="handle"
      type="text"
      autocomplete="username"
      autocapitalize="none"
      spellcheck="false"
      placeholder="you.bsky.social"
      required
    />
    <Button class="primary-action" type="submit">
      Continue with Atmosphere
    </Button>
  </form>
  <Button
    variant="secondary"
    class="atmosphere-toggle"
    type="button"
    id={ids.toggle}
    aria-controls={`${ids.emailForm} ${ids.handleForm}`}
    hidden
  >
    Sign in with Atmosphere
  </Button>
{/if}
<a href="/recover" class="recovery-link">Can't sign in?</a>
