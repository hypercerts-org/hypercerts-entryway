import { randomBytes } from "node:crypto";
import type { Express, Request, Response, NextFunction } from "express";
import { renderPreviewIndex } from "#entryway-ssr/preview";
import type { ClientEmailRenderer } from "../../mail/client-template.js";
import {
  extractTrustedBranding,
  type ClientMetadataResolver,
  type ResolvedClientBranding,
} from "../../oauth/client-metadata.js";
import { DEFAULT_BRAND, renderExperiencePage } from "../../ui/experience.js";

export interface PreviewRenderers {
  emailForm: (props: Record<string, unknown>) => { body: string };
  codeForm: (props: Record<string, unknown>) => { body: string };
  signup: (props: Record<string, unknown>) => { body: string };
  recovery: (props: Record<string, unknown>) => { body: string };
  consent: (props: Record<string, unknown>) => { body: string };
}

export interface MountPreviewRoutesOptions {
  app: Express;
  isPreviewEnabled: () => Promise<boolean>;
  isTrustedClient: (clientId: string) => Promise<boolean>;
  clientMetadataResolver: ClientMetadataResolver;
  clientEmailRenderer: ClientEmailRenderer;
  renderers: PreviewRenderers;
}

function queryString(req: Request, key: string): string {
  const raw = req.query[key];
  return typeof raw === "string" ? raw.trim() : "";
}

function parseColorScheme(req: Request): "light" | "dark" | undefined {
  const value = queryString(req, "scheme").toLowerCase();
  if (value === "light" || value === "dark") return value;
  return undefined;
}

function previewIndexScript(nonce: string): string {
  return `<script nonce="${nonce}">(function(){var input=document.getElementById('preview-client-id');var scheme=document.getElementById('preview-scheme');var links=document.querySelectorAll('#preview-links a[data-preview-base]');if(!input||!scheme)return;try{if(!input.value&&localStorage.getItem('entryway:preview:client_id'))input.value=localStorage.getItem('entryway:preview:client_id')||'';if(scheme.value==='system'&&localStorage.getItem('entryway:preview:scheme'))scheme.value=localStorage.getItem('entryway:preview:scheme')||'system';}catch(e){}function sync(){var cid=input.value.trim();var sc=scheme.value;try{localStorage.setItem('entryway:preview:client_id',cid);localStorage.setItem('entryway:preview:scheme',sc);}catch(e){}links.forEach(function(a){var base=a.getAttribute('data-preview-base')||'';var parts=base.split('?');var p=new URLSearchParams(parts[1]||'');if(cid)p.set('client_id',cid);if(sc==='light'||sc==='dark')p.set('scheme',sc);var qs=p.toString();a.setAttribute('href',qs?parts[0]+'?'+qs:parts[0]);});}input.addEventListener('input',sync);scheme.addEventListener('change',sync);sync();})();</script>`;
}

export function mountPreviewRoutes({
  app,
  isPreviewEnabled,
  isTrustedClient,
  clientMetadataResolver,
  clientEmailRenderer,
  renderers,
}: MountPreviewRoutesOptions): void {
  const requireEnabled = (req: Request, res: Response, next: NextFunction) => {
    void isPreviewEnabled()
      .then((enabled) => {
        if (!enabled) {
          res
            .status(404)
            .json({ error: "NotFound", message: "Unknown endpoint" });
          return;
        }
        next();
      })
      .catch(next);
  };

  async function resolvePreviewBranding(req: Request): Promise<{
    clientId: string;
    clientName?: string | undefined;
    branding: ResolvedClientBranding;
  }> {
    const clientId = queryString(req, "client_id");
    if (!clientId) return { clientId: "", branding: {} };
    const trusted = await isTrustedClient(clientId);
    if (!trusted) return { clientId, branding: {} };
    const metadata = await clientMetadataResolver.resolve(clientId, {
      noCache: true,
    });
    return {
      clientId,
      clientName: metadata.client_name,
      branding: extractTrustedBranding(clientId, metadata, true),
    };
  }

  function sendPreviewPage(
    res: Response,
    title: string,
    body: string,
    options: {
      layout: "oauth" | "standalone";
      branding?: ResolvedClientBranding;
      colorScheme?: "light" | "dark" | undefined;
      scriptNonce?: string;
    },
  ): void {
    const rendered = renderExperiencePage({
      title,
      body,
      brand: DEFAULT_BRAND,
      policy: {
        layout: options.layout,
        ...(options.branding ?? {}),
        ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
        ...(options.scriptNonce ? { scriptNonce: options.scriptNonce } : {}),
      },
    });
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": rendered.contentSecurityPolicy,
    });
    res.status(200).type("html").send(rendered.html);
  }

  app.get("/preview", requireEnabled, async (req, res, next) => {
    try {
      const clientId = queryString(req, "client_id");
      const scheme = parseColorScheme(req);
      const nonce = randomBytes(16).toString("base64");
      const body =
        renderPreviewIndex({
          clientId,
          scheme: scheme ?? "system",
          cacheEntries: clientMetadataResolver.getCacheStatus(),
        }).body + previewIndexScript(nonce);
      sendPreviewPage(res, "Branding & Email Previews", body, {
        layout: "standalone",
        colorScheme: scheme,
        scriptNonce: nonce,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/preview/cache-status", requireEnabled, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ entries: clientMetadataResolver.getCacheStatus() });
  });

  app.get("/preview/login", requireEnabled, async (req, res, next) => {
    try {
      const { branding } = await resolvePreviewBranding(req);
      const body = renderers.emailForm({
        flow: "preview-flow",
        csrf: "preview-csrf",
      }).body;
      sendPreviewPage(res, "Sign in", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/preview/login-otp", requireEnabled, async (req, res, next) => {
    try {
      const { branding } = await resolvePreviewBranding(req);
      const body = renderers.codeForm({
        flow: "preview-flow",
        csrf: "preview-csrf",
        shownEmail: "alice@example.org",
        changeEmail: "alice@example.org",
        error: queryString(req, "error"),
        oauth: true,
      }).body;
      sendPreviewPage(res, "Check your email", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  });

  const handleSignupPreview = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      const { branding } = await resolvePreviewBranding(req);
      const body = renderers.signup({
        flow: "preview-flow",
        csrf: "preview-csrf",
        error: queryString(req, "error"),
        intro: "Your email is verified. Choose your handle.",
        button: "Create account",
        handle: {
          value: "",
          placeholder: "alice",
          readonly: false,
          suffix: ".entryway.example",
          hint: "Enter a name and .entryway.example is added for you.",
          suggestions: null,
        },
      }).body;
      sendPreviewPage(res, "Create your account", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  };
  app.get("/preview/signup", requireEnabled, handleSignupPreview);
  app.get("/preview/choose-handle", requireEnabled, handleSignupPreview);

  app.get("/preview/recovery", requireEnabled, async (req, res, next) => {
    try {
      const { branding } = await resolvePreviewBranding(req);
      const body = renderers.recovery({
        step: "request",
        csrf: "preview-csrf",
      }).body;
      sendPreviewPage(res, "Recover your account", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/preview/recovery-otp", requireEnabled, async (req, res, next) => {
    try {
      const { branding } = await resolvePreviewBranding(req);
      const body = renderers.recovery({
        step: "verify",
        csrf: "preview-csrf",
        challengeId: "preview-challenge",
      }).body;
      sendPreviewPage(res, "Recover your account", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/preview/consent", requireEnabled, async (req, res, next) => {
    try {
      const { clientId, clientName, branding } =
        await resolvePreviewBranding(req);
      const body = renderers.consent({
        flow: "preview-flow",
        csrf: "preview-csrf",
        did: "did:plc:previewaccount1234567890",
        handle: "alice.entryway.example",
        clientId: clientId || "https://app.example.org/client-metadata.json",
        clientName: clientName?.trim() ?? "",
        scopes: [
          {
            label: "AT Protocol account access",
            values: [
              {
                value: "atproto",
                description: "Sign in with your AT Protocol account.",
              },
            ],
          },
        ],
        canChoose: false,
      }).body;
      sendPreviewPage(res, "Authorize application", body, {
        layout: "oauth",
        branding,
        colorScheme: parseColorScheme(req),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/preview/emails/otp", requireEnabled, async (req, res, next) => {
    try {
      const clientId = queryString(req, "client_id") || undefined;
      const isNewUser = queryString(req, "new_user") === "1";
      const scheme = parseColorScheme(req);
      const message = await clientEmailRenderer.renderPreviewEmail({
        clientId,
        email: "alice@example.org",
        code: "12345678",
        isNewUser,
      });
      const schemeOverride =
        scheme === "dark"
          ? `<style>:root{color-scheme:dark}body{background:#121212!important;color:#f2f2f4!important}</style>`
          : scheme === "light"
            ? `<style>:root{color-scheme:light}</style>`
            : "";
      res.set({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Preview-Subject": encodeURIComponent(message.subject),
        ...(message.fromName
          ? { "X-Preview-From-Name": encodeURIComponent(message.fromName) }
          : {}),
      });
      res
        .status(200)
        .type("html")
        .send(
          schemeOverride ? `${schemeOverride}${message.html}` : message.html,
        );
    } catch (error) {
      next(error);
    }
  });
}
