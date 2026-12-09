<script lang="ts">
  import { Button, Checkbox, Input } from "@hypercerts-org/ui-svelte";
  import type { AdminPublicTrustView } from "./types.js";

  interface Props {
    csrf: string;
    suggestedInboundToken: string;
    trust: AdminPublicTrustView;
    defaults?: {
      hostId?: string;
      serviceDid?: string;
      publicUrl?: string;
      internalUrl?: string;
      order?: string;
      stagedIncomingMigration?: boolean;
    };
  }

  let { csrf, suggestedInboundToken, trust, defaults = {} }: Props = $props();
</script>

<div class="admin-page-header">
  <div>
    <p class="admin-breadcrumb"><a href="/admin">← PDS Fleet</a></p>
    <h2>Stage a new PDS host</h2>
    <p class="muted">
      Staging records the host configuration and encrypted credentials without
      associating it or enabling account placement.
    </p>
  </div>
</div>

<form method="post" action="/admin/pds/stage" class="admin-card admin-form">
  <input type="hidden" name="csrf" value={csrf} />
  <input type="hidden" name="expectedRevision" value="0" />

  <div class="admin-field-grid">
    <div>
      <label for="stage-host-id">Host ID</label>
      <Input
        id="stage-host-id"
        name="hostId"
        type="text"
        placeholder="pds-1"
        value={defaults.hostId ?? ""}
        required
      />
      <small class="muted">
        Letters, digits, dots, underscores, or hyphens.
      </small>
    </div>

    <div>
      <label for="stage-order">Placement order</label>
      <Input
        id="stage-order"
        name="order"
        type="number"
        value={defaults.order ?? "10"}
        required
      />
      <small class="muted">Lower values receive new signups first.</small>
    </div>
  </div>

  <label for="stage-service-did">PDS service DID</label>
  <Input
    id="stage-service-did"
    name="serviceDid"
    type="text"
    placeholder="did:web:pds.example.org"
    value={defaults.serviceDid ?? ""}
    required
  />

  <div class="admin-field-grid">
    <div>
      <label for="stage-public-url">Public URL (HTTPS)</label>
      <Input
        id="stage-public-url"
        name="publicUrl"
        type="url"
        placeholder="https://pds.example.org"
        value={defaults.publicUrl ?? ""}
        required
      />
    </div>

    <div>
      <label for="stage-internal-url">Internal URL (HTTPS)</label>
      <Input
        id="stage-internal-url"
        name="internalUrl"
        type="url"
        placeholder="https://pds.internal.example.org"
        value={defaults.internalUrl ?? ""}
        required
      />
    </div>
  </div>

  <label for="stage-outbound-password">Outbound PDS admin password</label>
  <Input
    id="stage-outbound-password"
    name="outboundPassword"
    type="password"
    autocomplete="new-password"
    required
  />
  <small class="muted">
    Matches <code>PDS_ADMIN_PASSWORD</code> on the PDS. Stored encrypted; never displayed
    again.
  </small>

  <label for="stage-inbound-token">Inbound callback token</label>
  <Input
    id="stage-inbound-token"
    name="inboundToken"
    type="text"
    value={suggestedInboundToken}
    required
  />
  <small class="muted">
    Pre-generated 32-byte base64url secret for
    <code>PDS_ENTRYWAY_ADMIN_TOKEN</code> on the PDS. Copy it before saving; it will
    not be shown again.
  </small>

  <div class="admin-checkbox-row">
    <Checkbox
      label="Opt in to staged incoming migration (requires #5831 staged PDS image)"
      name="stagedIncomingMigration"
      value="true"
      checked={defaults.stagedIncomingMigration === true}
      style="min-height: 0; padding: 0;"
    />
  </div>

  <div class="admin-form-actions">
    <Button type="submit">Stage PDS host</Button>
    <a class="button secondary" href="/admin">Cancel</a>
  </div>
</form>

<details class="admin-card admin-details">
  <summary>Entryway public trust variables for the PDS operator</summary>
  <p class="muted">
    Apply these environment variables to the PDS and restart it before running
    the outbound check:
  </p>
  <pre class="admin-code-block">{`PDS_ENTRYWAY_URL=${trust.issuer}
PDS_ENTRYWAY_DID=${trust.serviceDid}
PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX=${trust.jwtPublicKeyHex}
PDS_ENTRYWAY_PLC_ROTATION_KEY_K256_PUBLIC_KEY_DID=${trust.plcRotationKeyDid}`}</pre>
</details>
