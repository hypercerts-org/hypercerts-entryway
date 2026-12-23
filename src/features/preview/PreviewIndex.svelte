<script lang="ts">
  import { Input } from "@hypercerts-org/ui-svelte";

  interface CacheEntry {
    clientId: string;
    expiresAt: number;
  }

  interface Props {
    clientId?: string;
    scheme?: "system" | "light" | "dark";
    cacheEntries?: CacheEntry[];
  }

  let { clientId = "", scheme = "system", cacheEntries = [] }: Props = $props();

  const routes = [
    { path: "/preview/login", label: "Sign in — email" },
    { path: "/preview/login-otp", label: "Sign in — code" },
    { path: "/preview/choose-handle", label: "Choose your handle" },
    { path: "/preview/recovery", label: "Account recovery — email step" },
    { path: "/preview/recovery-otp", label: "Account recovery — OTP step" },
    { path: "/preview/chooser", label: "Continue with an existing account" },
    { path: "/preview/consent", label: "OAuth consent screen" },
    {
      path: "/preview/emails/otp",
      label: "Sign-in code email (returning user)",
    },
    {
      path: "/preview/emails/otp?new_user=1",
      label: "Sign-in code email (new user)",
    },
  ];

  function buildHref(basePath: string): string {
    const [path = basePath, query] = basePath.split("?");
    const pairs: string[] = query ? [query] : [];
    if (clientId) pairs.push(`client_id=${encodeURIComponent(clientId)}`);
    if (scheme === "light" || scheme === "dark") pairs.push(`scheme=${scheme}`);
    return pairs.length > 0 ? `${path}?${pairs.join("&")}` : path;
  }
</script>

<p class="muted">
  Iterate on trusted-client <code>branding.css</code>, light/dark favicons, and
  OTP email templates with fixture data and cache bypass. Keep preview routes
  disabled in production.
</p>

<form method="get" action="/preview" id="preview-controls">
  <label for="preview-client-id">Client metadata URL (client_id)</label>
  <Input
    id="preview-client-id"
    name="client_id"
    type="url"
    value={clientId}
    placeholder="https://app.example.org/client-metadata.json"
  />
  <label for="preview-scheme">Color scheme</label>
  <select id="preview-scheme" name="scheme">
    <option value="system" selected={scheme === "system"}>
      System default
    </option>
    <option value="light" selected={scheme === "light"}>Light mode</option>
    <option value="dark" selected={scheme === "dark"}>Dark mode</option>
  </select>
  <button type="submit">Update preview links</button>
</form>

<section aria-labelledby="preview-pages-heading">
  <h2 id="preview-pages-heading">Preview pages</h2>
  <ul class="settings-list" id="preview-links">
    {#each routes as route (route.path)}
      <li>
        <a href={buildHref(route.path)} data-preview-base={route.path}>
          {route.label}
        </a>
      </li>
    {/each}
  </ul>
</section>

<section aria-labelledby="preview-cache-heading">
  <h2 id="preview-cache-heading">
    Client metadata cache ({cacheEntries.length})
  </h2>
  <p class="muted">
    JSON endpoint: <a href="/preview/cache-status">/preview/cache-status</a>
  </p>
  {#if cacheEntries.length === 0}
    <p class="muted">No active entries in the client metadata cache.</p>
  {:else}
    <ul class="settings-list">
      {#each cacheEntries as entry (entry.clientId)}
        <li>
          <code>{entry.clientId}</code>
          <span>Expires {new Date(entry.expiresAt).toISOString()}</span>
        </li>
      {/each}
    </ul>
  {/if}
</section>
