<script lang="ts">
  let {
    csrf,
    did,
    handle,
    challengeId,
    passwordEnabled,
    when,
    error,
    errorField,
  }: {
    csrf: string;
    did: string;
    handle: string;
    challengeId: string;
    passwordEnabled: boolean;
    when?: string;
    error?: string;
    errorField?: "token" | "password";
  } = $props();
</script>

<p>Selected account: <strong>{handle}</strong> (<code>{did}</code>)</p>
{#if error}<p role="alert" id="deletion-error">{error}</p>{/if}
{#if when}
  <p role="status">
    A code was sent to your primary email. When you enter it, the account is
    deactivated and connected apps are signed out. The code expires in ten
    minutes. The account will be deleted after
    <strong>{when}</strong>, with its repository and blobs. Until then you can
    keep it by reactivating it.
  </p>
{:else}
  <p role="status">
    A deletion code was sent to your primary email. This deletes your repository
    and blobs.
  </p>
{/if}
<form
  method="post"
  action={when ? "/account/delete-later-confirm" : "/account/delete-confirm"}
>
  <input type="hidden" name="csrf" value={csrf} /><input
    type="hidden"
    name="did"
    value={did}
  /><input type="hidden" name="confirm" value={handle} /><input
    type="hidden"
    name="challengeId"
    value={challengeId}
  />{#if when}<input type="hidden" name="when" value={when} />{/if}
  <label>
    Deletion code<input
      name="token"
      type="text"
      autocomplete="one-time-code"
      maxlength="256"
      required
      aria-invalid={errorField === "token" ? "true" : undefined}
      aria-describedby={errorField === "token" ? "deletion-error" : undefined}
    />
  </label>
  {#if passwordEnabled}<label>
      Current password<input
        name="password"
        type="password"
        autocomplete="current-password"
        maxlength="256"
        required
        aria-invalid={errorField === "password" ? "true" : undefined}
        aria-describedby={errorField === "password"
          ? "deletion-error"
          : undefined}
      />
    </label>{/if}
  <button type="submit">
    {when ? "Schedule deletion" : "Permanently delete account"}
  </button>
</form>
<a href={`/account?did=${encodeURIComponent(did)}&view=account#lifecycle`}>
  Return to account settings
</a>
