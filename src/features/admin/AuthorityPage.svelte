<script lang="ts">
  import { Button } from "@hypercerts-org/ui-svelte";
  import type {
    AdminKeyringStatusView,
    AdminPublicTrustView,
  } from "./types.js";

  interface Props {
    csrf: string;
    phase: string;
    generation: number;
    trust: AdminPublicTrustView;
    keyring: AdminKeyringStatusView;
    associatedCount: number;
  }

  let { csrf, phase, generation, trust, keyring, associatedCount }: Props =
    $props();
</script>

<section class="admin-card" aria-labelledby="phase-heading">
  <h2 id="phase-heading">Authority Phase</h2>
  <dl class="identity">
    <dt>Current phase</dt>
    <dd><strong data-testid="authority-phase">{phase}</strong></dd>
    <dt>Generation</dt>
    <dd>{generation}</dd>
    <dt>Associated PDS hosts</dt>
    <dd>{associatedCount}</dd>
  </dl>
  {#if phase === "bootstrap"}
    <p class="muted">
      Activating transitions the database from <code>bootstrap</code> to
      <code>registry-serving</code>. After activation, restart Entryway nodes to
      serve account and OAuth traffic.
    </p>
    <form method="post" action="/admin/authority/activate">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="expectedGeneration" value={generation} />
      <Button type="submit">Activate registry serving</Button>
    </form>
  {:else}
    <p class="muted">This authority is serving registered PDS hosts.</p>
  {/if}
</section>

<section class="admin-card" aria-labelledby="trust-heading">
  <h2 id="trust-heading">Entryway Public Trust Settings</h2>
  <p class="muted">
    Provide these environment variables to PDS operators before running an
    outbound check:
  </p>
  <pre
    class="admin-code-block"
    data-testid="public-trust-vars">{`PDS_ENTRYWAY_URL=${trust.issuer}
PDS_ENTRYWAY_DID=${trust.serviceDid}
PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX=${trust.jwtPublicKeyHex}
PDS_ENTRYWAY_PLC_ROTATION_KEY_K256_PUBLIC_KEY_DID=${trust.plcRotationKeyDid}`}</pre>
</section>

<section class="admin-card" aria-labelledby="keyring-heading">
  <h2 id="keyring-heading">Registry Keyring</h2>
  <dl class="identity">
    <dt>Configured</dt>
    <dd>{keyring.configured ? "Yes" : "No"}</dd>
    <dt>Ready</dt>
    <dd>{keyring.ready ? "Yes" : "No"}</dd>
    <dt>Active key ID</dt>
    <dd><code>{keyring.activeKeyId ?? "—"}</code></dd>
    <dt>Referenced key IDs</dt>
    <dd>
      {#if keyring.referencedKeyIds.length}
        <code>{keyring.referencedKeyIds.join(", ")}</code>
      {:else}
        None
      {/if}
    </dd>
    <dt>Missing references</dt>
    <dd>{keyring.missingCount ?? 0}</dd>
  </dl>
  {#if keyring.activeKeyId}
    <form method="post" action="/admin/authority/rewrap">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="activeKeyId" value={keyring.activeKeyId} />
      <Button type="submit">
        Rewrap stored secrets under {keyring.activeKeyId}
      </Button>
    </form>
  {/if}
</section>
