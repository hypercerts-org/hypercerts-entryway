<script lang="ts">
  let { csrf, did, handle }: { csrf: string; did: string; handle: string } =
    $props();
</script>

<p>Current handle: <strong>{handle}</strong></p>
<form method="post" action="/account/handle">
  <input type="hidden" name="csrf" value={csrf} />
  <input type="hidden" name="did" value={did} />
  <label>
    New handle<input
      name="handle"
      type="text"
      value={handle}
      maxlength="253"
      required
    />
  </label>
  <button type="submit">Update handle</button>
</form>
<section aria-labelledby="own-domain-title-{did}">
  <h2 id="own-domain-title-{did}">Use a domain you own</h2>
  <p>Publish one of these first, then enter the domain above:</p>
  <ul>
    <li>
      A DNS TXT record named <code>_atproto.your-domain</code> with the value
      <code>did={did}</code>
    </li>
    <li>
      A file at <code>https://your-domain/.well-known/atproto-did</code> that
      contains only <code>{did}</code>
    </li>
  </ul>
  <p>
    Keep it published. Without it, apps show your handle as invalid. A new DNS
    record can take some time to become visible.
  </p>
</section>
