<script lang="ts">
  import type { Snippet } from "svelte";
  import {
    Server,
    KeyRound,
    Shield,
    Users,
    SlidersHorizontal,
    Menu,
    ArrowLeft,
    Ticket,
    UserCog,
  } from "@lucide/svelte";
  import type { AdminScope } from "../../database/admin-store.port.js";
  import type { AdminFlashMessage } from "./types.js";

  type Section =
    | "fleet"
    | "accounts"
    | "invites"
    | "authority"
    | "clients"
    | "admins"
    | "operators";

  interface Props {
    role: AdminScope["role"];
    /** What the start page is called for this role. */
    homeLabel: string;
    section: Section;
    heading: string;
    phase: string;
    adminDid: string;
    adminHandle: string | null;
    csrf: string;
    flash?: AdminFlashMessage | null;
    backHref?: string | null;
    backLabel?: string;
    content: Snippet;
  }

  let {
    role,
    homeLabel,
    section,
    heading,
    phase,
    adminDid,
    adminHandle = null,
    csrf,
    flash = null,
    backHref = null,
    backLabel = homeLabel,
    content,
  }: Props = $props();

  interface NavigationLink {
    section: Section;
    href: string;
    label: string;
    icon: typeof Server;
  }
  const sharedLinks: NavigationLink[] = $derived([
    { section: "fleet", href: "/admin", label: homeLabel, icon: Server },
    {
      section: "accounts",
      href: "/admin/accounts",
      label: "Accounts",
      icon: Users,
    },
  ]);
  const fleetLinks: NavigationLink[] = [
    {
      section: "invites",
      href: "/admin/invites",
      label: "Invites",
      icon: Ticket,
    },
    {
      section: "authority",
      href: "/admin/authority",
      label: "Authority & Keyring",
      icon: KeyRound,
    },
    {
      section: "clients",
      href: "/admin/clients",
      label: "Clients & Settings",
      icon: SlidersHorizontal,
    },
    {
      section: "admins",
      href: "/admin/admins",
      label: "Administrators",
      icon: Shield,
    },
    {
      section: "operators",
      href: "/admin/operators",
      label: "Operator Groups",
      icon: UserCog,
    },
  ];
  // The routes refuse an operator by themselves; this only leaves out links
  // that would lead to a refusal.
  const links = $derived(
    role === "fleet-admin" ? [...sharedLinks, ...fleetLinks] : sharedLinks,
  );
</script>

{#snippet navigation()}
  <nav aria-label="Administrator navigation">
    {#each links as link (link.section)}
      <a
        href={link.href}
        aria-current={section === link.section ? "page" : undefined}
      >
        <link.icon aria-hidden="true" size={20} />
        {link.label}
      </a>
    {/each}
  </nav>
{/snippet}

<div class="account-shell admin-shell">
  <aside class="account-sidebar">
    <span class="hc-lockup" role="img" aria-label="Hypercerts"></span>
    <div class="admin-brand-block">
      <strong class="account-brand">Entryway Admin</strong>
      <span
        class={`admin-badge ${phase === "registry-serving" ? "admin-badge-ok" : "admin-badge-warn"}`}
        data-testid="authority-phase-badge"
      >
        {phase === "registry-serving" ? "Serving" : "Bootstrap"}
      </span>
    </div>
    {@render navigation()}
    <div class="sidebar-footer">
      <p class="sidebar-account">
        {#if adminHandle}
          <strong>{adminHandle}</strong><br />
        {/if}
        <small><code data-testid="admin-session-did">{adminDid}</code></small>
      </p>
      <form method="post" action="/admin/logout">
        <input type="hidden" name="csrf" value={csrf} />
        <button type="submit">Sign out</button>
      </form>
    </div>
  </aside>

  <div class="account-main admin-main">
    <header class="account-mobile-header">
      {#if backHref}
        <a href={backHref}>
          <ArrowLeft aria-hidden="true" size={18} />
          {backLabel}
        </a>
      {:else}
        <details>
          <summary>
            <Menu aria-hidden="true" size={18} /> Menu
          </summary>
          <div class="mobile-menu-panel">
            {@render navigation()}
            <form method="post" action="/admin/logout">
              <input type="hidden" name="csrf" value={csrf} />
              <button type="submit">Sign out</button>
            </form>
          </div>
        </details>
      {/if}
      <h1>{heading}</h1>
      <strong>
        <span class="hc-mark" role="img" aria-label="Hypercerts"></span>
        Admin
      </strong>
    </header>

    <div class="admin-content">
      {#if flash}
        <div
          class={`admin-flash ${flash.kind === "error" ? "admin-flash-error" : "admin-flash-success"}`}
          role={flash.kind === "error" ? "alert" : "status"}
          data-testid="admin-flash"
        >
          {flash.text}
        </div>
      {/if}
      {@render content()}
    </div>
  </div>
</div>
