import type { ClientMetadata } from "../oauth/client-metadata.js";
import {
  SERVICE_NAME,
  createOtpMessage,
  sanitizeHeaderValue,
} from "./templates.js";
import type { MailMessage, OtpEmailBranding } from "./types.js";

const MAX_TEMPLATE_SIZE = 100_000;
const TEMPLATE_CACHE_TTL_MS = 10 * 60_000;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[ch] ?? ch;
  });
}

export function normalizeAllowedTemplateDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const domains: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const host = item.trim().toLowerCase();
    if (host && /^[a-z0-9.-]+$/.test(host) && !host.startsWith(".")) {
      if (!domains.includes(host)) domains.push(host);
    }
  }
  return domains;
}

export interface TemplateRenderVars {
  code: string;
  appName: string;
  logoUri?: string | undefined;
  email: string;
  isNewUser: boolean;
}

export function renderClientEmailTemplate(
  templateHtml: string,
  vars: TemplateRenderVars,
): string {
  let out = templateHtml;
  out = out.replace(
    /\{\{#is_new_user\}\}([\s\S]*?)\{\{\/is_new_user\}\}/g,
    (_, inner: string) => (vars.isNewUser ? inner : ""),
  );
  out = out.replace(
    /\{\{\^is_new_user\}\}([\s\S]*?)\{\{\/is_new_user\}\}/g,
    (_, inner: string) => (vars.isNewUser ? "" : inner),
  );
  out = out.replaceAll("{{code}}", escapeHtml(vars.code));
  out = out.replaceAll("{{app_name}}", escapeHtml(vars.appName));
  out = out.replaceAll("{{logo_uri}}", escapeHtml(vars.logoUri ?? ""));
  out = out.replaceAll("{{email}}", escapeHtml(vars.email));
  return out;
}

export function renderClientEmailSubject(
  subjectTemplate: string,
  vars: { code: string; appName: string },
): string {
  const rendered = subjectTemplate
    .replaceAll("{{code}}", vars.code)
    .replaceAll("{{app_name}}", vars.appName);
  return sanitizeHeaderValue(rendered);
}

export interface ClientEmailRenderer {
  prepareOtpBranding(input: {
    clientId?: string | undefined;
    email: string;
    isNewUser: boolean;
    noCache?: boolean | undefined;
  }): Promise<(code: string) => OtpEmailBranding>;
  buildOtpBranding(input: {
    clientId?: string | undefined;
    email: string;
    code: string;
    isNewUser: boolean;
    noCache?: boolean | undefined;
  }): Promise<OtpEmailBranding>;
  renderPreviewEmail(input: {
    clientId?: string | undefined;
    email: string;
    code: string;
    isNewUser: boolean;
  }): Promise<MailMessage>;
  clearCache(): void;
}

export function createClientEmailRenderer({
  fetchTemplateImpl,
  isTrustedClient,
  resolveClientMetadata,
  getAllowedDomains = async () => [],
  now = () => Date.now(),
}: {
  fetchTemplateImpl: (input: string, init?: RequestInit) => Promise<Response>;
  isTrustedClient: (clientId: string) => Promise<boolean>;
  resolveClientMetadata: (
    clientId: string,
    options?: { noCache?: boolean },
  ) => Promise<ClientMetadata>;
  getAllowedDomains?: () => Promise<string[]>;
  now?: () => number;
}): ClientEmailRenderer {
  const cache = new Map<string, { html: string; fetchedAt: number }>();

  async function fetchTemplate(
    uri: string,
    noCache: boolean,
  ): Promise<string | null> {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:") return null;

    const allowedDomains = normalizeAllowedTemplateDomains(
      await getAllowedDomains(),
    );
    if (
      allowedDomains.length > 0 &&
      !allowedDomains.includes(parsed.hostname.toLowerCase())
    ) {
      return null;
    }

    if (!noCache) {
      const cached = cache.get(parsed.href);
      if (cached && now() - cached.fetchedAt < TEMPLATE_CACHE_TTL_MS) {
        return cached.html;
      }
    }

    try {
      const response = await fetchTemplateImpl(parsed.href, {
        headers: { accept: "text/html, text/plain;q=0.5" },
        redirect: "error",
      });
      if (!response.ok) return null;
      const html = await response.text();
      if (Buffer.byteLength(html, "utf8") > MAX_TEMPLATE_SIZE) return null;
      if (!html.includes("{{code}}")) return null;
      cache.set(parsed.href, { html, fetchedAt: now() });
      return html;
    } catch {
      return null;
    }
  }

  async function prepareOtpBranding({
    clientId,
    email,
    isNewUser,
    noCache = false,
  }: {
    clientId?: string | undefined;
    email: string;
    isNewUser: boolean;
    noCache?: boolean | undefined;
  }): Promise<(code: string) => OtpEmailBranding> {
    if (!clientId || !(await isTrustedClient(clientId))) {
      return () => ({ isNewUser });
    }
    const metadata = await resolveClientMetadata(clientId, { noCache });
    // `client_name` is optional. The mail then names the service, as a
    // template-less client's mail does; only a real name becomes the sender.
    const clientName = sanitizeHeaderValue(metadata.client_name ?? "");
    const appName = clientName || SERVICE_NAME;
    const rawTemplate = metadata.email_template_uri
      ? await fetchTemplate(metadata.email_template_uri, noCache)
      : null;
    return (code: string): OtpEmailBranding => {
      const customSubject = metadata.email_subject_template
        ? renderClientEmailSubject(metadata.email_subject_template, {
            code,
            appName,
          })
        : undefined;
      const customHtml = rawTemplate
        ? renderClientEmailTemplate(rawTemplate, {
            code,
            appName,
            logoUri: metadata.logo_uri,
            email,
            isNewUser,
          })
        : undefined;
      if (!customHtml) {
        // Without its own HTML template a client is named in the body only:
        // Certified sends the mail. A subject template of its own still applies.
        return {
          isNewUser,
          ...(customSubject ? { subject: customSubject } : {}),
          ...(clientName ? { appName: clientName } : {}),
        };
      }
      return {
        isNewUser,
        ...(clientName ? { fromName: clientName } : {}),
        subject:
          customSubject ??
          (isNewUser
            ? `Welcome to ${appName} — your sign-in code`
            : `Your ${appName} sign-in code`),
        html: customHtml,
        text: `Your ${appName} verification code is ${code}. This code expires in 10 minutes. If you did not request it, ignore this message.`,
      };
    };
  }

  async function buildOtpBranding({
    clientId,
    email,
    code,
    isNewUser,
    noCache = false,
  }: {
    clientId?: string | undefined;
    email: string;
    code: string;
    isNewUser: boolean;
    noCache?: boolean | undefined;
  }): Promise<OtpEmailBranding> {
    const render = await prepareOtpBranding({
      clientId,
      email,
      isNewUser,
      noCache,
    });
    return render(code);
  }

  return {
    prepareOtpBranding,
    buildOtpBranding,
    async renderPreviewEmail({ clientId, email, code, isNewUser }) {
      const branding = await buildOtpBranding({
        clientId,
        email,
        code,
        isNewUser,
        noCache: true,
      });
      return createOtpMessage(email, code, "sign-in", undefined, branding);
    },
    clearCache() {
      cache.clear();
    },
  };
}
