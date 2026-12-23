<script lang="ts">
  let {
    csrf,
    did,
    status,
    deleteAfter,
    delays = [],
  }: {
    csrf: string;
    did: string;
    status: string;
    deleteAfter?: string;
    delays?: number[];
  } = $props();
  // Older dates can carry an offset, so every one goes through Date.
  const scheduled = $derived.by(() => {
    if (!deleteAfter) return undefined;
    const date = new Date(deleteAfter);
    return Number.isFinite(date.getTime())
      ? `${date.toISOString().replace("T", " ").slice(0, 16)} UTC`
      : undefined;
  });
</script>

<section id="lifecycle" aria-labelledby="lifecycle-title">
  <h2 id="lifecycle-title">Account lifecycle</h2>
  <p>Status: {status}</p>
  {#if status === "deactivated" && scheduled}
    <p>
      This account will be deleted after <strong>{scheduled}</strong>, with its
      repository and blobs. To keep it, reactivate it before then.
    </p>
  {/if}
  <p>
    Deactivation pauses repository writes. Reactivation restores them. Deleting
    the account removes the repository and blobs; the DID history remains.
  </p>
  <p>
    <a
      class="button"
      href={`/account/manage/status?did=${encodeURIComponent(did)}`}
    >
      {status === "active" ? "Deactivate account" : "Reactivate account"}
    </a>
  </p>
  <form method="post" action="/account/delete">
    <input type="hidden" name="csrf" value={csrf} /><input
      type="hidden"
      name="did"
      value={did}
    /><label>
      Type your handle to delete this test account<input
        name="confirm"
        type="text"
        autocomplete="off"
        required
      />
    </label><button type="submit">Delete test account</button>
  </form>
  {#if delays.length}
    <h3>Delete later</h3>
    <p>
      We send a code to your primary email. When you enter it, the account is
      deactivated, and connected apps and app passwords are removed.
      Reactivating the account does not restore app passwords; create new ones.
      It is deleted when the time you choose has passed, unless you reactivate
      it.{scheduled ? " The new date replaces the current one." : ""}
    </p>
    <form method="post" action="/account/delete-later">
      <input type="hidden" name="csrf" value={csrf} /><input
        type="hidden"
        name="did"
        value={did}
      /><label>
        Delete the account in<select name="days">
          {#each delays as days (days)}
            <option value={days} selected={days === 30}>{days} days</option>
          {/each}
        </select>
      </label><label>
        Type your handle to schedule the deletion<input
          name="confirm"
          type="text"
          autocomplete="off"
          required
        />
      </label><button type="submit">Schedule deletion</button>
    </form>
  {/if}
</section>
