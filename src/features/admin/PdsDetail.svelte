<script lang="ts">
  import { Button, Checkbox, Input } from "@hypercerts-org/ui-svelte";
  import { Activity, AlertTriangle, CheckCircle2, Clock } from "@lucide/svelte";
  import type { ComponentProps } from "svelte";
  import AdminKeysPanel from "./AdminKeysPanel.svelte";
  import {
    isSpacesMigrationComplete,
    spacesMigrationBadge,
    unpublishedKemCount,
  } from "./host-health.js";
  import type {
    AdminDrainStatusView,
    AdminHealthSummary,
    AdminHostListItem,
    AdminHostRevisionView,
    AdminIncidentSummary,
    AdminOutboundCheckReceipt,
    AdminPolicySide,
    AdminPublicTrustView,
    AdminRetentionStatusView,
    PdsImportState,
    PdsImportStatus,
    PdsKeyRotationStatus,
    PdsOnboardingMode,
    VerifierPolicyAction,
  } from "./types.js";

  interface CandidateView {
    revision: number;
    serviceDid?: string;
    publicUrl?: string;
    internalUrl?: string;
    order?: number;
    stagedIncomingMigration?: boolean;
    changes?: string[];
  }

  interface AttestationView {
    attestationId?: string;
    revision?: number;
    receiptId?: string;
    attestedAt?: number;
    onboardingMode?: PdsOnboardingMode;
    exportDigest?: string;
    expectedAccountCount?: number;
    trustUnconfirmedEmails?: boolean;
  }

  interface Props {
    csrf: string;
    phase: string;
    handleDomains: string[];
    trust: AdminPublicTrustView;
    host: {
      hostId: string;
      revision: number;
      order: number;
      association: "unassociated" | "associated";
      lifecycle: "disabled" | "enabled" | "draining" | "retired";
      lifecycleVersion: number;
      activeRevision: number | null;
      stagedRevision: number;
      onboardingMode?: PdsOnboardingMode;
      importState?: PdsImportState;
    };
    staged: AdminHostRevisionView | null;
    active: AdminHostRevisionView | null;
    candidate: CandidateView | null;
    unfinished: Record<string, unknown> | null;
    outbound: {
      pending: boolean;
      last: AdminOutboundCheckReceipt | null;
    };
    health: AdminHealthSummary | null;
    incident: AdminIncidentSummary | null;
    attestation: AttestationView | null;
    policy: {
      current: AdminPolicySide | null;
      intended: AdminPolicySide | null;
    } | null;
    policyAction: VerifierPolicyAction | null;
    drain: AdminDrainStatusView | null;
    retention: AdminRetentionStatusView | null;
    drainTargets: AdminHostListItem[];
    importStatus?: PdsImportStatus | null;
    keyRotation?: PdsKeyRotationStatus | null;
    adminKeys: ComponentProps<typeof AdminKeysPanel>;
  }

  let {
    csrf,
    phase,
    handleDomains,
    trust,
    host,
    staged,
    active,
    candidate,
    unfinished,
    outbound,
    health,
    incident,
    attestation,
    policy,
    policyAction,
    drain,
    retention,
    drainTargets,
    importStatus = null,
    keyRotation = null,
    adminKeys,
  }: Props = $props();

  const currentRevision = $derived(active ?? staged);
  const hostPath = $derived(`/admin/pds/${encodeURIComponent(host.hostId)}`);
  const lastCheck = $derived(outbound?.last ?? null);
  const checkMatchesStaged = $derived(
    lastCheck !== null &&
      lastCheck.revision === host.stagedRevision &&
      lastCheck.reason === "ok" &&
      !lastCheck.expired,
  );
  const hasCandidate = $derived(
    host.association === "associated" &&
      host.activeRevision !== null &&
      host.stagedRevision !== host.activeRevision,
  );
  const policyDiffers = $derived(
    Boolean(
      policy?.current &&
      policy.intended &&
      policy.current.fingerprint !== policy.intended.fingerprint,
    ),
  );
  const policyStepOrder: VerifierPolicyAction[] = [
    "advance",
    "check",
    "reauthorize",
  ];
  function policyStep(step: VerifierPolicyAction): {
    text: string;
    tone: "ok" | "warn" | "neutral";
  } {
    const next = policyAction ? policyStepOrder.indexOf(policyAction) : -1;
    const index = policyStepOrder.indexOf(step);
    if (index < next) return { text: "Done", tone: "ok" };
    if (index === next) return { text: "Next", tone: "warn" };
    return { text: "Waiting", tone: "neutral" };
  }
  const modeChangedOnCandidate = $derived(
    Boolean(
      active &&
      staged &&
      hasCandidate &&
      active.stagedIncomingMigration !== staged.stagedIncomingMigration,
    ),
  );

  function formatTime(ms: number | null | undefined): string {
    if (!ms || !Number.isFinite(ms)) return "—";
    return `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  }

  function lifecycleActions(
    current: Props["host"]["lifecycle"],
  ): { command: string; label: string; style?: string }[] {
    switch (current) {
      case "disabled":
        return [
          { command: "enable", label: "Enable placement" },
          { command: "drain", label: "Enter draining", style: "secondary" },
          { command: "retire", label: "Retire host", style: "secondary" },
        ];
      case "enabled":
        return [
          {
            command: "disable",
            label: "Disable placement",
            style: "secondary",
          },
          { command: "drain", label: "Enter draining", style: "secondary" },
        ];
      case "draining":
        return [
          {
            command: "disable",
            label: "Return to disabled",
            style: "secondary",
          },
          { command: "retire", label: "Retire host" },
        ];
      case "retired":
        return [];
    }
  }
</script>

<div class="admin-page-header">
  <div>
    <p class="admin-breadcrumb"><a href="/admin">← PDS Fleet</a></p>
    <div class="admin-host-title-row">
      <h2 data-testid="pds-detail-host-id">{host.hostId}</h2>
      <span
        class="admin-badge admin-badge-neutral"
        data-testid="pds-association"
      >
        {host.association}
      </span>
      {#if host.association === "associated"}
        <span
          class="admin-badge admin-badge-neutral"
          data-testid="pds-lifecycle"
        >
          {host.lifecycle} (v{host.lifecycleVersion})
        </span>
      {/if}
      {#if health}
        <span
          class={`admin-badge admin-badge-${
            health.state === "healthy" && health.fresh
              ? "ok"
              : health.state === "unhealthy"
                ? "error"
                : "warn"
          }`}
          data-testid="pds-health-badge"
        >
          {#if health.state === "healthy" && health.fresh}
            <CheckCircle2 aria-hidden="true" size={14} /> Healthy
          {:else if health.state === "unhealthy"}
            <AlertTriangle aria-hidden="true" size={14} /> Unhealthy
          {:else if health.state === "healthy"}
            <Clock aria-hidden="true" size={14} /> Stale
          {:else}
            <Activity aria-hidden="true" size={14} /> {health.state}
          {/if}
        </span>
      {/if}
    </div>
    {#if currentRevision}
      <p class="muted">
        {currentRevision.publicUrl} · <code>{currentRevision.serviceDid}</code>
      </p>
    {/if}
    <p>
      <a
        href={`/admin/accounts?hostId=${encodeURIComponent(host.hostId)}`}
        data-testid="pds-accounts-link"
      >
        View accounts on this PDS
      </a>
    </p>
    <p>
      <a
        href={`/admin/invites?hostId=${encodeURIComponent(host.hostId)}`}
        data-testid="pds-invites-link"
      >
        Invite codes for this PDS
      </a>
    </p>
  </div>
</div>

<!-- 0. Verifier Policy Change -->
{#if policyAction && policy?.current && policy.intended}
  <section
    class="admin-card admin-card-accent"
    aria-labelledby="policy-change-heading"
    data-testid="policy-change-card"
  >
    <h3 id="policy-change-heading">Verifier policy changed</h3>
    {#if host.association === "associated"}
      <p>
        This host is not authorized under this node's verifier policy, for
        example after a change to <code>PDS_REGISTRY_TARGETS</code> or a release that
        changes how the policy is computed. Until all three steps are done, Entryway
        places no new accounts on this host and makes no authenticated calls to it.
      </p>
      {#if policyAction === "resolve-successor"}
        <div class="admin-subnote" data-testid="policy-successor-step">
          <strong>
            First resolve pending successor revision {host.stagedRevision}.
          </strong>
          The steps below refuse while a successor is staged.
          {#if policyDiffers}
            Withdraw it now and stage it again after reauthorization.
          {:else}
            Withdraw it, or check and promote it under Pending successor
            revision.
          {/if}
          <form method="post" action={`${hostPath}/withdraw`}>
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="revision" value={host.stagedRevision} />
            <button type="submit" class="secondary">
              Withdraw successor revision {host.stagedRevision}
            </button>
          </form>
        </div>
      {/if}
      <ol>
        <li>
          <span class={`admin-badge admin-badge-${policyStep("advance").tone}`}>
            {policyStep("advance").text}
          </span>
          <strong>Advance the verifier policy.</strong>
          Entryway refuses health samples and outbound checks for this host until
          the stored policy matches this node's; sampling resumes on its own afterwards.
          With several nodes, advance only after every node has restarted and reports
          the same <code>fingerprint.verifier.digest</code> on
          <code>/_ready</code>; an earlier advance makes the nodes that have not
          restarted refuse this host.
          {#if policyAction === "advance"}
            <form method="post" action={`${hostPath}/policy`}>
              <input type="hidden" name="csrf" value={csrf} />
              <input
                type="hidden"
                name="revision"
                value={policy.intended.revision}
              />
              <input
                type="hidden"
                name="expectedGeneration"
                value={policy.current.generation}
              />
              <input
                type="hidden"
                name="fingerprint"
                value={policy.intended.fingerprint}
              />
              <Button type="submit">
                Advance to generation {policy.current.generation + 1}
              </Button>
            </form>
          {/if}
        </li>
        <li>
          <span class={`admin-badge admin-badge-${policyStep("check").tone}`}>
            {policyStep("check").text}
          </span>
          <strong>Run an outbound check under the new policy.</strong>
          If it fails, the receipt under Outbound Verification shows which probe failed.
          {#if policyAction === "check"}
            <form method="post" action={`${hostPath}/check`}>
              <input type="hidden" name="csrf" value={csrf} />
              <input
                type="hidden"
                name="expectedRevision"
                value={host.activeRevision}
              />
              <Button type="submit">
                Run outbound check (rev {host.activeRevision})
              </Button>
            </form>
          {/if}
        </li>
        <li>
          <span
            class={`admin-badge admin-badge-${policyStep("reauthorize").tone}`}
          >
            {policyStep("reauthorize").text}
          </span>
          <strong>Reauthorize the active revision</strong> with that check's
          receipt.
          {#if policyAction === "reauthorize" && lastCheck}
            <form method="post" action={`${hostPath}/reauthorize`}>
              <input type="hidden" name="csrf" value={csrf} />
              <input
                type="hidden"
                name="revision"
                value={host.activeRevision}
              />
              <input
                type="hidden"
                name="policyGeneration"
                value={lastCheck.verifierPolicyGeneration}
              />
              <input
                type="hidden"
                name="receiptId"
                value={lastCheck.receiptId}
              />
              <Button type="submit">
                Reauthorize revision {host.activeRevision} under generation {lastCheck.verifierPolicyGeneration}
              </Button>
            </form>
          {/if}
        </li>
      </ol>
    {:else}
      <p>
        The stored verifier policy does not cover staged revision
        {policy.intended.revision} under this node's policy. Advancing it discards
        earlier checks; then run the outbound check and continue onboarding below.
      </p>
      <form method="post" action={`${hostPath}/policy`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="revision" value={policy.intended.revision} />
        <input
          type="hidden"
          name="expectedGeneration"
          value={policy.current.generation}
        />
        <input
          type="hidden"
          name="fingerprint"
          value={policy.intended.fingerprint}
        />
        <Button type="submit">
          Advance to generation {policy.current.generation + 1}
        </Button>
      </form>
    {/if}
  </section>
{/if}

<!-- 1. Health & Incidents -->
{#if host.association === "associated"}
  <section class="admin-card" aria-labelledby="health-heading">
    <h3 id="health-heading">Health &amp; Incidents</h3>
    {#if health}
      <dl class="identity">
        <dt>State</dt>
        <dd>
          <strong>{health.state}</strong>
          ({health.fresh ? "fresh" : "stale"}{#if health.split}, split probe{/if})
        </dd>
        <dt>Probe results</dt>
        <dd>
          Public: {health.publicOk === null
            ? "—"
            : health.publicOk
              ? "OK"
              : "Failed"} · Internal: {health.internalOk === null
            ? "—"
            : health.internalOk
              ? "OK"
              : "Failed"}
        </dd>
        <dt>Counters</dt>
        <dd>
          {health.successes} consecutive successes · {health.failures} consecutive
          failures
        </dd>
        <dt>Last observed</dt>
        <dd>{formatTime(health.observedAt)}</dd>
        {#if health.spacesMigration}
          {@const sm = health.spacesMigration}
          {@const smBadge = spacesMigrationBadge(sm)}
          {@const smUnpublished = unpublishedKemCount(sm)}
          <dt>Spaces migration</dt>
          <dd data-testid="pds-spaces-migration">
            {#if smBadge}
              <span class={`admin-badge admin-badge-${smBadge.tone}`}>
                {smBadge.text}
              </span>
            {/if}
            <span>Publisher: <code>{sm.publisher}</code></span>
            {#if isSpacesMigrationComplete(sm)}
              <span data-testid="pds-spaces-complete">Complete</span>
              <span>
                (<code>PDS_SPACES_MIGRATION=complete</code>, counters omitted)
              </span>
            {:else if sm.total !== undefined}
              <div>
                {#if smUnpublished !== null}
                  Unpublished: {smUnpublished} ·
                {/if}
                Keys published: {sm.keysPublished ?? 0} / {sm.total} · Stores migrated:
                {sm.storesMigrated ?? 0} / {sm.total}
              </div>
              <div>
                Unpublishable: {sm.unpublishable ?? 0} · Deactivated: {sm.deactivated ??
                  0} · Failing: {sm.failing ?? 0} · Sweep failing: {sm.sweepFailing ??
                  0}
              </div>
            {/if}
          </dd>
        {/if}
      </dl>
    {:else}
      <p class="muted">No health observations recorded yet.</p>
    {/if}
    {#if policyDiffers && host.lifecycle !== "retired"}
      <div
        class="admin-flash admin-flash-error"
        role="status"
        data-testid="health-policy-refused"
      >
        Health samples are refused under the stored verifier policy, so these
        results stop updating. Sampling resumes on its own once you advance the
        policy.
      </div>
    {/if}
    {#if incident?.state === "open"}
      <div class="admin-flash admin-flash-error" role="status">
        Open health incident ({incident.cause}) since {formatTime(
          incident.openedAt,
        )}.
      </div>
    {/if}
  </section>
{/if}

<!-- 2. Configuration Overview & Structured Editor -->
<section class="admin-card" aria-labelledby="config-heading">
  <h3 id="config-heading">
    Configuration
    {#if active}
      <small class="muted">· Active revision {active.revision}</small>
    {:else if staged}
      <small class="muted">· Staged revision {staged.revision}</small>
    {/if}
  </h3>

  {#if currentRevision}
    <dl class="identity">
      <dt>Host ID</dt>
      <dd><code>{currentRevision.hostId}</code></dd>
      <dt>Service DID</dt>
      <dd><code>{currentRevision.serviceDid}</code></dd>
      <dt>Public URL</dt>
      <dd><code>{currentRevision.publicUrl}</code></dd>
      <dt>Internal URL</dt>
      <dd><code>{currentRevision.internalUrl}</code></dd>
      <dt>Placement order</dt>
      <dd>{currentRevision.order}</dd>
      <dt>Staged incoming migration</dt>
      <dd>
        {currentRevision.stagedIncomingMigration
          ? "Enabled"
          : "Disabled (stock)"}
      </dd>
      <dt>Inbound callback status</dt>
      <dd>Unproven (stock PDS verified outbound)</dd>
    </dl>
  {/if}

  <div class="admin-subnote">
    <strong>Handle domains</strong>
    <p class="muted">
      Entryway domains: {handleDomains.join(", ")}. Change them under
      <a href="/admin/clients">Clients &amp; Settings</a>.
    </p>
  </div>

  {#if currentRevision && host.lifecycle !== "retired"}
    <details class="admin-details">
      <summary>
        {host.association === "associated"
          ? "Stage successor revision (edit configuration or rotate credentials)"
          : "Edit staged configuration (create next revision)"}
      </summary>
      <form method="post" action={`${hostPath}/stage`} class="admin-form">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="expectedRevision" value={host.revision} />
        <input
          type="hidden"
          name="serviceDid"
          value={currentRevision.serviceDid}
        />

        {#if host.association === "associated"}
          <input
            type="hidden"
            name="publicUrl"
            value={currentRevision.publicUrl}
          />
          <input
            type="hidden"
            name="internalUrl"
            value={currentRevision.internalUrl}
          />
          <input
            type="hidden"
            name="order"
            value={String(currentRevision.order)}
          />
          <p class="muted">
            For an associated host, endpoints, service DID, and placement order
            are fixed. A successor revision updates the staged incoming
            migration mode and/or rotates credentials.
          </p>
        {:else}
          <div class="admin-field-grid">
            <div>
              <label for="edit-public-url">Public URL</label>
              <Input
                id="edit-public-url"
                name="publicUrl"
                type="url"
                value={staged?.publicUrl ?? currentRevision.publicUrl}
                required
              />
            </div>
            <div>
              <label for="edit-internal-url">Internal URL</label>
              <Input
                id="edit-internal-url"
                name="internalUrl"
                type="url"
                value={staged?.internalUrl ?? currentRevision.internalUrl}
                required
              />
            </div>
          </div>

          <label for="edit-order">Placement order</label>
          <Input
            id="edit-order"
            name="order"
            type="number"
            value={String(staged?.order ?? currentRevision.order)}
            required
          />
        {/if}

        <div class="admin-checkbox-row">
          <Checkbox
            label="Staged incoming migration"
            name="stagedIncomingMigration"
            value="true"
            checked={staged?.stagedIncomingMigration ??
              currentRevision.stagedIncomingMigration}
            style="min-height: 0; padding: 0;"
          />
        </div>

        <div class="admin-field-grid">
          <div>
            <label for="edit-outbound-pw">
              New outbound PDS admin password
              {host.association === "associated" ? "(optional)" : "(required)"}
            </label>
            <Input
              id="edit-outbound-pw"
              name="outboundPassword"
              type="password"
              autocomplete="new-password"
              required={host.association !== "associated"}
            />
          </div>
          <div>
            <label for="edit-inbound-tok">
              New inbound callback token
              {host.association === "associated" ? "(optional)" : "(required)"}
            </label>
            <Input
              id="edit-inbound-tok"
              name="inboundToken"
              type="text"
              autocomplete="off"
              required={host.association !== "associated"}
            />
          </div>
        </div>
        <small class="muted">
          The inbound callback token is 32 random bytes in base64url: 43
          characters, no padding.
          {#if host.association === "associated"}
            Leave credential fields blank to keep the active revision's stored
            secrets unchanged.
          {:else}
            Unassociated restaging requires both credentials (distinct from
            Entryway's admin password).
          {/if}
        </small>

        <div class="admin-form-actions">
          <Button type="submit">
            {host.association === "associated"
              ? "Stage successor revision"
              : "Save new staged revision"}
          </Button>
        </div>
      </form>
    </details>
  {/if}
</section>

<!-- 3. Pending Successor Revision (Associated Host) -->
{#if hasCandidate && staged}
  <section
    class="admin-card admin-card-accent"
    aria-labelledby="successor-heading"
  >
    <h3 id="successor-heading">
      Pending successor revision {staged.revision}
    </h3>
    <dl class="identity">
      <dt>Public URL</dt>
      <dd><code>{staged.publicUrl}</code></dd>
      <dt>Internal URL</dt>
      <dd><code>{staged.internalUrl}</code></dd>
      <dt>Order</dt>
      <dd>{staged.order}</dd>
      <dt>Staged incoming migration</dt>
      <dd>{staged.stagedIncomingMigration ? "Enabled" : "Disabled"}</dd>
      {#if candidate?.changes?.length}
        <dt>Changed fields</dt>
        <dd>{candidate.changes.join(", ")}</dd>
      {/if}
    </dl>

    {#if unfinished && unfinished.import && unfinished.import !== "none"}
      <div class="admin-flash admin-flash-error" role="status">
        This host's import has not completed, so every promotion, including a
        credential-only one, is refused until it does.
      </div>
    {:else if unfinished && Object.values(unfinished).some((v) => Number(v) > 0)}
      <div class="admin-flash admin-flash-error" role="status">
        Unfinished work is present on this host; review before promoting a mode
        change.
      </div>
    {/if}

    <div class="admin-inline-actions">
      <form method="post" action={`${hostPath}/check`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="expectedRevision" value={staged.revision} />
        <Button type="submit">
          Run outbound check (rev {staged.revision})
        </Button>
      </form>

      <form method="post" action={`${hostPath}/withdraw`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="revision" value={staged.revision} />
        <button type="submit" class="secondary">Withdraw successor</button>
      </form>
    </div>

    {#if checkMatchesStaged && lastCheck}
      <form method="post" action={`${hostPath}/promote`} class="admin-form">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="revision" value={staged.revision} />
        <input type="hidden" name="receiptId" value={lastCheck.receiptId} />
        <Checkbox
          label="Updated configuration has been applied on the PDS"
          name="configurationApplied"
          value="true"
          required
          style="min-height: 0; padding: 0;"
        />
        <Checkbox
          label="The PDS was restarted before the outbound check"
          name="restartedBeforeCheck"
          value="true"
          required
          style="min-height: 0; padding: 0;"
        />
        {#if modeChangedOnCandidate}
          <Checkbox
            label="I confirm this PDS build matches the declared staged incoming migration mode"
            name="modeDeclared"
            value="true"
            required
            style="min-height: 0; padding: 0;"
          />
        {/if}
        <Button type="submit">Promote revision {staged.revision}</Button>
      </form>
    {/if}
  </section>
{/if}

<!-- 4. Outbound Check & Unassociated Onboarding -->
<section class="admin-card" aria-labelledby="verify-heading">
  <h3 id="verify-heading">
    {host.association === "unassociated"
      ? "Onboarding & Verification"
      : "Outbound Verification"}
  </h3>

  {#if host.association === "unassociated"}
    <details class="admin-details">
      <summary>1. Apply Entryway public trust variables on this PDS</summary>
      <pre class="admin-code-block">{`PDS_ENTRYWAY_URL=${trust.issuer}
PDS_ENTRYWAY_DID=${trust.serviceDid}
PDS_ENTRYWAY_JWT_VERIFY_KEY_K256_PUBLIC_KEY_HEX=${trust.jwtPublicKeyHex}
PDS_ENTRYWAY_PLC_ROTATION_KEY=${trust.plcRotationKeyDid}`}</pre>
    </details>
  {/if}

  <div class="admin-inline-actions">
    <form method="post" action={`${hostPath}/check`}>
      <input type="hidden" name="csrf" value={csrf} />
      <input
        type="hidden"
        name="expectedRevision"
        value={host.activeRevision ?? host.stagedRevision}
      />
      <Button type="submit">
        Run outbound check (rev {host.activeRevision ?? host.stagedRevision})
      </Button>
    </form>
  </div>

  {#if lastCheck}
    <dl class="identity" data-testid="outbound-check-receipt">
      <dt>Last checked revision</dt>
      <dd>
        Rev {lastCheck.revision} ·
        <strong>
          {lastCheck.reason === "ok"
            ? "Passed"
            : (lastCheck.reason ?? "Failed")}
        </strong>
        {#if lastCheck.expired}
          (expired){/if}
      </dd>
      <dt>Checks</dt>
      <dd>
        Public DID: {lastCheck.publicDidOk ? "OK" : "Fail"} · Internal DID: {lastCheck.internalDidOk
          ? "OK"
          : "Fail"} · Public OAuth: {lastCheck.publicMetadataOk ? "OK" : "Fail"} ·
        Internal OAuth: {lastCheck.internalMetadataOk ? "OK" : "Fail"} · Admin auth:
        {lastCheck.adminOk ? "OK" : "Fail"}
      </dd>
      <dt>Receipt ID</dt>
      <dd><code>{lastCheck.receiptId}</code></dd>
      <dt>Expires</dt>
      <dd>{formatTime(lastCheck.expiresAt)}</dd>
    </dl>
  {:else}
    <p class="muted">No outbound check has been run yet.</p>
  {/if}

  {#if host.association === "unassociated" && staged?.stagedIncomingMigration}
    <hr class="admin-divider" />
    <p data-testid="staged-mode-blocks-association">
      This revision has staged incoming migration turned on, so the host cannot
      be attested or associated. Turn it off under Edit staged configuration and
      run the outbound check again. To use staged incoming migration, turn it on
      in a successor revision after the host is associated.
    </p>
  {:else if host.association === "unassociated" && checkMatchesStaged && lastCheck}
    <hr class="admin-divider" />
    <h4>Attest empty-stock PDS configuration</h4>
    <form method="post" action={`${hostPath}/attest`} class="admin-form">
      <input type="hidden" name="csrf" value={csrf} />
      <input type="hidden" name="revision" value={host.stagedRevision} />
      <input type="hidden" name="receiptId" value={lastCheck.receiptId} />
      <Checkbox
        label="This PDS is an unmodified empty stock PDS (no pre-existing accounts)"
        name="emptyStock"
        value="true"
        required
        style="min-height: 0; padding: 0;"
      />
      <Checkbox
        label="Entryway public trust settings were applied on the PDS"
        name="manifestApplied"
        value="true"
        required
        style="min-height: 0; padding: 0;"
      />
      <Checkbox
        label="The host's unique inbound callback credential was applied"
        name="callbackCredentialApplied"
        value="true"
        required
        style="min-height: 0; padding: 0;"
      />
      <Checkbox
        label="The PDS was restarted before running the outbound check"
        name="restartedBeforeCheck"
        value="true"
        required
        style="min-height: 0; padding: 0;"
      />
      <Button type="submit">Record attestation</Button>
    </form>

    <details class="admin-details" data-testid="existing-stock-attest-section">
      <summary>Attest existing stock PDS (with pre-existing accounts)</summary>
      <form method="post" action={`${hostPath}/attest`} class="admin-form">
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="revision" value={host.stagedRevision} />
        <input type="hidden" name="receiptId" value={lastCheck.receiptId} />
        <input type="hidden" name="onboardingMode" value="existing-stock" />
        <label for="attest-export-digest">Export digest (SHA-256 hex)</label>
        <Input
          id="attest-export-digest"
          name="exportDigest"
          type="text"
          required
        />
        <label for="attest-expected-count">Expected account count</label>
        <Input
          id="attest-expected-count"
          name="expectedAccountCount"
          type="number"
          min="1"
          required
        />
        <div class="admin-checkbox-row">
          <Checkbox
            label="Trust unconfirmed PDS emails for Email OTP sign-in (opt-in)"
            name="trustUnconfirmedEmails"
            value="true"
            style="min-height: 0; padding: 0;"
          />
        </div>
        <div
          class="admin-banner admin-banner-warn"
          role="note"
          data-testid="trust-unconfirmed-warning"
        >
          <div>
            <strong>Warning: unconfirmed email binding</strong>
            <p>
              Checking this option binds unconfirmed PDS emails to Better Auth
              so those accounts can sign in immediately via Email OTP. Leave
              unchecked unless you trust the source PDS's unconfirmed email
              records.
            </p>
          </div>
        </div>
        <Checkbox
          label="Entryway public trust settings were applied on the PDS"
          name="manifestApplied"
          value="true"
          required
          style="min-height: 0; padding: 0;"
        />
        <Checkbox
          label="The host's unique inbound callback credential was applied"
          name="callbackCredentialApplied"
          value="true"
          required
          style="min-height: 0; padding: 0;"
        />
        <Checkbox
          label="The PDS was restarted before running the outbound check"
          name="restartedBeforeCheck"
          value="true"
          required
          style="min-height: 0; padding: 0;"
        />
        <div class="admin-form-actions">
          <Button type="submit">Record existing-stock attestation</Button>
        </div>
      </form>
    </details>
  {/if}

  {#if host.association === "unassociated" && attestation?.attestationId}
    <hr class="admin-divider" />
    <h4>Associate host</h4>
    <p class="muted">
      Attestation <code>{attestation.attestationId}</code> recorded for revision
      {attestation.revision ?? host.stagedRevision}. Associating enrolls the
      host with placement disabled until you enable it.
    </p>
    <form method="post" action={`${hostPath}/associate`}>
      <input type="hidden" name="csrf" value={csrf} />
      <input
        type="hidden"
        name="revision"
        value={attestation.revision ?? host.stagedRevision}
      />
      <input
        type="hidden"
        name="attestationId"
        value={attestation.attestationId}
      />
      <Button type="submit">Associate PDS host</Button>
    </form>
  {/if}
</section>

<!-- 4b. Account Import (Existing-Stock PDS) -->
{#if host.association === "associated" && host.onboardingMode === "existing-stock"}
  {@const session = importStatus?.session ?? null}
  {@const counts = importStatus?.counts ?? null}
  <section
    class="admin-card"
    aria-labelledby="import-heading"
    data-testid="pds-import-card"
  >
    <h3 id="import-heading">Account Import</h3>
    <dl class="identity">
      <dt>Import state</dt>
      <dd>
        <span
          class={`admin-badge admin-badge-${
            host.importState === "complete" ? "ok" : "warn"
          }`}
        >
          {host.importState ?? "pending"}
        </span>
      </dd>
      <dt>Session state</dt>
      <dd>{session ? session.state : "Not started"}</dd>
      {#if session}
        <dt>Progress</dt>
        <dd>{session.importedCount} / {session.expectedCount} imported</dd>
        <dt>Unconfirmed email policy</dt>
        <dd>
          {session.trustUnconfirmedEmails
            ? "Trusted (bind unconfirmed emails for Email OTP)"
            : "Not trusted (unconfirmed accounts stay unbound)"}
        </dd>
        <dt>Export digest</dt>
        <dd><code>{session.exportDigest}</code></dd>
      {:else if attestation?.onboardingMode === "existing-stock"}
        {#if attestation.expectedAccountCount !== undefined}
          <dt>Expected accounts</dt>
          <dd>{attestation.expectedAccountCount}</dd>
        {/if}
        {#if attestation.trustUnconfirmedEmails !== undefined}
          <dt>Unconfirmed email policy</dt>
          <dd>
            {attestation.trustUnconfirmedEmails
              ? "Trusted (bind unconfirmed emails for Email OTP)"
              : "Not trusted (unconfirmed accounts stay unbound)"}
          </dd>
        {/if}
        {#if attestation.exportDigest}
          <dt>Export digest</dt>
          <dd><code>{attestation.exportDigest}</code></dd>
        {/if}
      {/if}
      {#if counts}
        <dt>Account counts</dt>
        <dd>
          Confirmed: {counts.confirmed} · Unconfirmed: {counts.unconfirmed} · Bound:
          {counts.bound} · Unbound: {counts.unbound}
        </dd>
      {/if}
    </dl>
    {#if host.importState === "pending" && keyRotation?.keyStored !== true}
      <p class="muted" data-testid="import-needs-rotation-key">
        Set the PLC rotation key reference below. The import cannot complete
        without it.
      </p>
    {/if}
    <p class="muted">Import exported accounts using the operator CLI:</p>
    <pre
      class="admin-code-block">{`node scripts/import-pds-accounts.mjs --entryway-url <ENTRYWAY_URL> --host-id ${host.hostId} --revision ${host.activeRevision ?? host.stagedRevision} --file <export.json>`}</pre>
  </section>
{/if}

<!-- 4c. PLC Key Rotation (Existing-Stock PDS) -->
{#if host.association === "associated" && host.onboardingMode === "existing-stock"}
  {@const rotationCounts = keyRotation?.counts ?? null}
  {@const rotationDone =
    rotationCounts !== null &&
    rotationCounts.verified > 0 &&
    rotationCounts.pending +
      rotationCounts.excluded +
      rotationCounts.blocked ===
      0}
  <section
    class="admin-card"
    aria-labelledby="key-rotation-heading"
    data-testid="pds-key-rotation-card"
  >
    <h3 id="key-rotation-heading">PLC Key Rotation</h3>
    <p class="muted">
      Provide the key on the server as <code>
        {host.hostId}.&lt;reference&gt;.key
      </code>
      in <code>PDS_ROTATION_KEY_DIR</code>, or as a
      <code>PDS_ROTATION_KEYS</code>
      line in the container image. Enter only the reference, never the private key.
      After it is stored, remove the file or variable from every node: Entryway deletes
      only its own encrypted copy, when rotation completes or you discard it.
    </p>
    {#if phase === "bootstrap"}
      <p class="muted">
        Rotation starts after registry serving is activated and the nodes are
        restarted.
      </p>
    {/if}
    <dl class="identity">
      <dt>Rotation state</dt>
      <dd data-testid="key-rotation-state">
        {keyRotation ? keyRotation.state : "Not started"}
      </dd>
      <dt>Rotation key</dt>
      <dd data-testid="key-rotation-key-status">
        {keyRotation?.keyStored ? "Stored" : "Not stored"}
      </dd>
      {#if keyRotation?.publicKey}
        <dt>Last key entered</dt>
        <dd><code>{keyRotation.publicKey}</code></dd>
      {/if}
      {#if rotationCounts}
        <dt>Accounts</dt>
        <dd data-testid="key-rotation-counts">
          Verified: {rotationCounts.verified} · Pending: {rotationCounts.pending}
          · Blocked: {rotationCounts.blocked} · Excluded: {rotationCounts.excluded}
        </dd>
      {/if}
    </dl>
    {#if keyRotation && keyRotation.exceptions.length > 0}
      <table class="admin-table" data-testid="key-rotation-exceptions">
        <thead>
          <tr><th>DID</th><th>State</th><th>Reason</th><th>Last error</th></tr>
        </thead>
        <tbody>
          {#each keyRotation.exceptions as exception (exception.did)}
            <tr>
              <td><code>{exception.did}</code></td>
              <td>{exception.state}</td>
              <td>{exception.reason ?? ""}</td>
              <td>{exception.lastError ?? ""}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
    {#if rotationCounts && rotationCounts.pending + rotationCounts.excluded + rotationCounts.blocked > 0}
      <p>
        <a href={`${hostPath}/key-rotation.csv`} data-testid="key-rotation-csv">
          Download all accounts without Entryway keys (CSV)
        </a>
      </p>
    {/if}
    {#if !rotationDone}
      <form
        method="post"
        action={`${hostPath}/rotation-key`}
        class="admin-form"
      >
        <input type="hidden" name="csrf" value={csrf} />
        <label for="rotation-key-input">PDS rotation key reference</label>
        <Input
          id="rotation-key-input"
          name="keyRef"
          type="text"
          maxlength={32}
          pattern={"[A-Za-z0-9][A-Za-z0-9_\\-]{0,31}"}
          autocomplete="off"
          spellcheck={false}
          required
        />
        <Button type="submit">
          {keyRotation?.keyStored || keyRotation?.state === "discarded"
            ? "Replace rotation key"
            : "Store rotation key"}
        </Button>
      </form>
    {/if}
    {#if keyRotation?.state === "open" && (keyRotation.keyStored || keyRotation.counts.blocked > 0)}
      <form method="post" action={`${hostPath}/rotation-key-discard`}>
        <input type="hidden" name="csrf" value={csrf} />
        <button type="submit" class="admin-danger">Discard rotation key</button>
      </form>
    {/if}
  </section>
{/if}

<!-- 5. Lifecycle & Drain (Serving Mode) -->
{#if host.association === "associated" && phase === "registry-serving"}
  <section class="admin-card" aria-labelledby="lifecycle-heading">
    <h3 id="lifecycle-heading">Lifecycle &amp; Account Drain</h3>
    <p class="muted">
      Current lifecycle: <strong>{host.lifecycle}</strong> (version
      {host.lifecycleVersion}).
    </p>
    {#if host.lifecycle === "disabled" && host.importState === "pending"}
      <p class="muted" data-testid="enable-placement-blocked-reason">
        Placement cannot be enabled while existing-stock account import is
        pending. Complete the import first; cancelling it does not release the
        host.
      </p>
    {/if}
    {#if host.activeRevision !== null && lifecycleActions(host.lifecycle).length > 0}
      <div class="admin-inline-actions">
        {#each lifecycleActions(host.lifecycle) as action (action.command)}
          <form method="post" action={`${hostPath}/lifecycle`}>
            <input type="hidden" name="csrf" value={csrf} />
            <input type="hidden" name="command" value={action.command} />
            <input type="hidden" name="revision" value={host.activeRevision} />
            <input
              type="hidden"
              name="expectedLifecycleVersion"
              value={host.lifecycleVersion}
            />
            <button
              type="submit"
              class={action.style ?? ""}
              disabled={action.command === "enable" &&
                host.importState === "pending"}
            >
              {action.label}
            </button>
          </form>
        {/each}
      </div>
    {/if}

    {#if drain?.drain}
      <hr class="admin-divider" />
      <h4>Drain status ({drain.drain.state})</h4>
      <dl class="identity">
        <dt>Drain ID</dt>
        <dd><code>{drain.drain.id}</code> (v{drain.drain.version})</dd>
        <dt>Target host</dt>
        <dd>{drain.drain.targetHostId ?? "—"}</dd>
        <dt>Progress</dt>
        <dd>
          Complete: {drain.drain.counts.complete} · Pending: {drain.drain.counts
            .pending} · Admitted: {drain.drain.counts.admitted} · Finishing: {drain
            .drain.finishing} · Cancelled: {drain.drain.counts.cancelled} · Abandoned:
          {drain.drain.counts.abandoned}
        </dd>
        {#if drain.gate}
          <dt>Transfer gates</dt>
          <dd>
            Source readable: {drain.gate.sourceReadable ? "Yes" : "No"} · Destination
            eligible: {drain.gate.destinationEligible ? "Yes" : "No"}
          </dd>
        {/if}
      </dl>

      {#if drain.drain.errors?.length}
        <h5>Per-account drain errors</h5>
        <ul class="settings-list">
          {#each drain.drain.errors as item (item.did)}
            <li>
              <code>{item.did}</code>
              <span>{item.errorCode}</span>
            </li>
          {/each}
        </ul>
      {/if}

      {#if drain.drain.state === "active"}
        <form method="post" action={`${hostPath}/drain-cancel`}>
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="drainId" value={drain.drain.id} />
          <input
            type="hidden"
            name="expectedVersion"
            value={drain.drain.version}
          />
          <button type="submit" class="secondary">Cancel drain</button>
        </form>
      {/if}
    {/if}

    {#if host.activeRevision !== null && host.lifecycle !== "retired" && drain?.drain?.state !== "active"}
      <hr class="admin-divider" />
      <h4>Start account drain</h4>
      {#if drainTargets.length === 0}
        <p class="muted">
          Associate and enable at least one other PDS host to use as a drain
          destination.
        </p>
      {:else}
        <form
          method="post"
          action={`${hostPath}/drain-start`}
          class="admin-form"
        >
          <input type="hidden" name="csrf" value={csrf} />
          <input type="hidden" name="revision" value={host.activeRevision} />
          <input
            type="hidden"
            name="expectedLifecycleVersion"
            value={host.lifecycleVersion}
          />
          <label for="drain-target">Destination PDS</label>
          <select id="drain-target" name="targetHostId" required>
            {#each drainTargets as target (target.hostId)}
              <option value={target.hostId}>
                {target.hostId} ({target.lifecycle}{target.publicUrl
                  ? ` · ${target.publicUrl}`
                  : ""})
              </option>
            {/each}
          </select>
          <Button type="submit">Start drain to destination</Button>
        </form>
      {/if}
    {/if}
  </section>

  <!-- 6. Retirement & Retention Release -->
  {#if retention}
    <section class="admin-card" aria-labelledby="retirement-heading">
      <h3 id="retirement-heading">Retirement &amp; Retention</h3>
      <dl class="identity">
        <dt>References</dt>
        <dd><strong>{retention.references}</strong></dd>
        <dt>Placements</dt>
        <dd>
          Active: {retention.report.placements.active} · Deactivated: {retention
            .report.placements.deactivated} · Provisioning: {retention.report
            .placements
            .provisioning}{#if (retention.report.departureHolds ?? 0) > 0}
            · Departure holds: {retention.report.departureHolds}{/if}
        </dd>
        <dt>Open operations</dt>
        <dd>
          Claimed arrivals: {retention.report.operations.claimedArrivals} · Outbound
          moves: {retention.report.operations.outboundMoves} · Uncertain attempts:
          {retention.report.operations.uncertainAttempts} · Drain: {retention
            .report.operations.drain}
        </dd>
        <dt>Retained obligations</dt>
        <dd>
          Retained sources: {retention.report.retention.retainedSources} · Reserved
          keys: {retention.report.retention.reservedKeys} · Deleted accounts: {retention
            .report.deletedAccounts}
        </dd>
      </dl>

      {#if retention.report.retention.released}
        <p class="muted">
          Last released at {formatTime(
            retention.report.retention.released.releasedAt,
          )}
          ({retention.report.retention.released.current
            ? "current"
            : "superseded"}).
        </p>
      {/if}

      {#if host.lifecycle !== "retired" && !retention.report.retention.released?.current}
        <details class="admin-details">
          <summary>Release retention obligations for retirement</summary>
          <p class="muted">
            Releasing records your acknowledgement so the host can be retired.
            Nothing is deleted from any PDS; retained copies and backups remain
            the operator's responsibility.
          </p>
          <form
            method="post"
            action={`${hostPath}/release-retention`}
            class="admin-form"
          >
            <input type="hidden" name="csrf" value={csrf} />
            <input
              type="hidden"
              name="expectedLifecycleVersion"
              value={host.lifecycleVersion}
            />
            <input
              type="hidden"
              name="retainedSources"
              value={retention.report.retention.retainedSources}
            />
            <input
              type="hidden"
              name="reservedKeys"
              value={retention.report.retention.reservedKeys}
            />
            <input
              type="hidden"
              name="deletedAccounts"
              value={retention.report.deletedAccounts}
            />
            <Checkbox
              label="I understand returning migrated accounts to this PDS will no longer be possible"
              name="returnNoLongerPossible"
              value="true"
              required
              style="min-height: 0; padding: 0;"
            />
            <Checkbox
              label="I confirm the operator owns the PDS data and backups"
              name="operatorOwnsPdsDataAndBackups"
              value="true"
              required
              style="min-height: 0; padding: 0;"
            />
            <Checkbox
              label="I understand Spaces data is not carried automatically by Entryway"
              name="spacesDataNotCarried"
              value="true"
              required
              style="min-height: 0; padding: 0;"
            />
            <Button type="submit">Release retention obligations</Button>
          </form>
        </details>
      {/if}
    </section>
  {/if}
{/if}

<!-- 6b. Delegated Admin Keys -->
<AdminKeysPanel {...adminKeys} />

<!-- 7. Verifier Policy & Callback Credentials -->
<details class="admin-card admin-details">
  <summary>Verifier policy &amp; inbound callback credentials</summary>

  {#if policy}
    <h4>Outbound verifier policy</h4>
    <dl class="identity">
      <dt>Current DB policy</dt>
      <dd>
        {#if policy.current}
          Rev {policy.current.revision} · Gen {policy.current.generation} ·
          <code>{policy.current.fingerprint.slice(0, 16)}…</code>
        {:else}
          Not initialized
        {/if}
      </dd>
      <dt>Node intended policy</dt>
      <dd>
        {#if policy.intended}
          Rev {policy.intended.revision} ·
          <code>{policy.intended.fingerprint.slice(0, 16)}…</code>
        {:else}
          Not configured
        {/if}
      </dd>
    </dl>

    {#if policyAction}
      <p class="muted">
        Finish the steps under Verifier policy changed at the top of this page.
      </p>
    {:else if !policy.current && policy.intended}
      <p class="muted">
        The first outbound check records this policy as generation 1. To record
        it before checking:
      </p>
      <form method="post" action={`${hostPath}/policy`}>
        <input type="hidden" name="csrf" value={csrf} />
        <input type="hidden" name="revision" value={policy.intended.revision} />
        <input type="hidden" name="expectedGeneration" value="0" />
        <input
          type="hidden"
          name="fingerprint"
          value={policy.intended.fingerprint}
        />
        <button type="submit" class="secondary">
          Record verifier policy as generation 1
        </button>
      </form>
    {/if}
  {/if}

  <hr class="admin-divider" />
  <h4>Revoke inbound callback token</h4>
  <p class="muted">
    Revokes the stored inbound callback token for revision
    {host.activeRevision ?? host.stagedRevision}.
  </p>
  <form method="post" action={`${hostPath}/revoke-callback`}>
    <input type="hidden" name="csrf" value={csrf} />
    <input
      type="hidden"
      name="revision"
      value={host.activeRevision ?? host.stagedRevision}
    />
    <button type="submit" class="secondary">Revoke callback credential</button>
  </form>
</details>
