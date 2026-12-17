<script lang="ts">
  import { Button, Input, Select } from "@hypercerts-org/ui-svelte";
  import type { HandleMode } from "../../accounts/handle-mode.js";
  import type {
    AdminResendWebhookStatus,
    AdminRuntimeSettingEntry,
    AdminTrustedClientEntry,
  } from "./types.js";

  interface Props {
    csrf: string;
    clients: AdminTrustedClientEntry[];
    settings: AdminRuntimeSettingEntry[];
    emailTemplateAllowedDomains?: string[];
    previewRoutesEnabled?: boolean;
    resendWebhook?: AdminResendWebhookStatus;
    handleModes: readonly HandleMode[];
    defaultHandleMode: HandleMode;
  }

  let {
    csrf,
    clients,
    settings,
    emailTemplateAllowedDomains = [],
    previewRoutesEnabled = false,
    resendWebhook = { enabled: false, configured: false },
    handleModes,
    defaultHandleMode,
  }: Props = $props();

  const handleModeLabels: Record<HandleMode, string> = {
    picker: "Picker: the user types a handle",
    random: "Random: Entryway assigns a handle",
    "picker-with-random":
      "Picker with random: the user types a handle or generates one",
  };

  function formatTime(ms: number): string {
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }
</script>

<section class="admin-card" aria-labelledby="add-trusted-client-heading">
  <h2 id="add-trusted-client-heading">Whitelist OAuth Client</h2>
  <p class="muted">
    Whitelisted OAuth clients are trusted by Entryway's OAuth provider in
    addition to any clients configured via <code>OAUTH_TRUSTED_CLIENTS</code>.
    Provide the exact normalized HTTPS client metadata URL.
  </p>

  <form method="post" action="/admin/clients/add" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="trusted-client-id">Client metadata URL (client_id)</label>
    <Input
      id="trusted-client-id"
      name="clientId"
      type="url"
      placeholder="https://app.example.org/client-metadata.json"
      required
    />
    <div class="admin-form-actions">
      <Button type="submit">Add whitelisted client</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="trusted-clients-heading">
  <h2 id="trusted-clients-heading">
    Whitelisted OAuth Clients ({clients.length})
  </h2>
  {#if clients.length === 0}
    <p class="muted">No OAuth clients have been whitelisted yet.</p>
  {:else}
    <ul class="settings-list" data-testid="trusted-clients-list">
      {#each clients as client (client.clientId)}
        <li data-testid={`trusted-client-row-${client.clientId}`}>
          <div>
            <code>{client.clientId}</code>
          </div>
          <span>
            Added {formatTime(client.createdAt)}
            {#if client.addedByDid}
              by <code>{client.addedByDid}</code>
            {/if}
          </span>
          <div>
            <form method="post" action="/admin/clients/remove">
              <input type="hidden" name="csrf" value={csrf} />
              <input type="hidden" name="clientId" value={client.clientId} />
              <button type="submit">Remove</button>
            </form>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<section class="admin-card" aria-labelledby="email-domains-heading">
  <h2 id="email-domains-heading">Allowed Email Template Domains</h2>
  <p class="muted">
    Optional list of HTTPS hostnames allowed for whitelisted clients'
    <code>email_template_uri</code> templates (comma or newline separated). Leave
    blank to allow any HTTPS host for whitelisted clients.
  </p>
  <form method="post" action="/admin/clients/email-domains" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="email-template-domains">Allowed hostnames</label>
    <Input
      id="email-template-domains"
      name="domains"
      type="text"
      value={emailTemplateAllowedDomains.join(", ")}
      placeholder="app.example.org, cdn.example.org"
    />
    <div class="admin-form-actions">
      <Button type="submit">Save allowed domains</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="handle-mode-heading">
  <h2 id="handle-mode-heading">Default Signup Handle Mode</h2>
  <p class="muted">
    How new users get a handle when neither the authorize URL (<code>
      epds_handle_mode
    </code>) nor the client metadata names a mode. The default is
    <code>picker-with-random</code>.
  </p>
  <p>
    Current default:
    <strong data-testid="default-handle-mode-status">
      {defaultHandleMode}
    </strong>
  </p>
  <form method="post" action="/admin/clients/handle-mode" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="default-handle-mode">Default handle mode</label>
    <Select id="default-handle-mode" name="mode">
      {#each handleModes as mode (mode)}
        <option value={mode} selected={mode === defaultHandleMode}>
          {handleModeLabels[mode]}
        </option>
      {/each}
    </Select>
    <div class="admin-form-actions">
      <Button type="submit">Save default handle mode</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="preview-routes-heading">
  <h2 id="preview-routes-heading">Branding &amp; Email Preview Routes</h2>
  <p class="muted">
    When enabled, exposes read-only <code>/preview/*</code> routes for iterating
    on <code>branding.css</code>, light/dark favicons, and OTP email templates.
    Keep disabled in production: <code>/preview/cache-status</code> discloses recently
    cached client metadata URLs.
  </p>
  <p>
    Status:
    <strong data-testid="preview-routes-status">
      {previewRoutesEnabled ? "Enabled" : "Disabled"}
    </strong>
    {#if previewRoutesEnabled}
      — <a href="/preview">Open previews</a>
    {/if}
  </p>
  <form method="post" action="/admin/clients/preview-routes" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <input
      type="hidden"
      name="enabled"
      value={previewRoutesEnabled ? "false" : "true"}
    />
    <Button type="submit">
      {previewRoutesEnabled
        ? "Disable preview routes"
        : "Enable preview routes"}
    </Button>
  </form>
</section>

<section class="admin-card" aria-labelledby="resend-webhook-heading">
  <h2 id="resend-webhook-heading">Resend Email Event Logs</h2>
  <p class="muted">
    Only for operators who send Entryway mail through Resend. When enabled,
    <code>POST /webhooks/resend</code> verifies Resend's signed webhooks and
    writes delivery events for this instance's sender address to the service
    logs. Paste the endpoint's signing secret (<code>whsec_…</code>); it is
    stored encrypted with the registry keyring and is never shown again.
  </p>
  <p>
    Status:
    <strong data-testid="resend-webhook-status">
      {#if !resendWebhook.configured}
        Not configured
      {:else}
        {resendWebhook.enabled ? "Enabled" : "Disabled"}, signing secret stored
      {/if}
    </strong>
  </p>
  <form method="post" action="/admin/clients/resend-webhook" class="admin-form">
    <input type="hidden" name="csrf" value={csrf} />
    <label for="resend-webhook-secret">
      {resendWebhook.configured
        ? "Replace signing secret (leave blank to keep the stored one)"
        : "Signing secret"}
    </label>
    <Input
      id="resend-webhook-secret"
      name="secret"
      type="password"
      autocomplete="off"
      spellcheck={false}
      placeholder="whsec_…"
    />
    <label for="resend-webhook-enabled">
      <input
        id="resend-webhook-enabled"
        type="checkbox"
        name="enabled"
        value="true"
        checked={resendWebhook.enabled}
      />
      Log Resend delivery events
    </label>
    <div class="admin-form-actions">
      <Button type="submit">Save Resend webhook</Button>
    </div>
  </form>
</section>

<section class="admin-card" aria-labelledby="runtime-settings-heading">
  <h2 id="runtime-settings-heading">Runtime Settings ({settings.length})</h2>
  <p class="muted">
    Runtime settings stored in the authority database are available to Entryway
    features that read them without environment variable changes or restarts.
  </p>
  {#if settings.length === 0}
    <p class="muted">No runtime settings have been stored yet.</p>
  {:else}
    <ul class="settings-list" data-testid="runtime-settings-list">
      {#each settings as setting (setting.key)}
        <li data-testid={`runtime-setting-row-${setting.key}`}>
          <div>
            <strong><code>{setting.key}</code></strong>
            <code>{JSON.stringify(setting.value)}</code>
          </div>
          <span>
            Updated {formatTime(setting.updatedAt)}
            {#if setting.updatedByDid}
              by <code>{setting.updatedByDid}</code>
            {/if}
          </span>
        </li>
      {/each}
    </ul>
  {/if}
</section>
