import { escapeHtml } from "./html.mjs";
import { hidden } from "./forms.mjs";

/**
 * Render the account picker shared by every verified-email flow.
 *
 * Each account gets its own form posting `did` to `action`. `fields` is the
 * caller's pre-rendered hidden state (CSRF, flow or proof). The picker only
 * renders the accounts it is given: callers pass linked accounts from
 * accountAccess and must re-check the submitted DID against current bindings.
 */
const accountOption = ({ did, handle, status }, action, fields) => {
  const continueLabel = `Continue with this account: ${handle ?? did}, ${did}`;
  const identifier = escapeHtml(did);
  const statusLabel = status ? ` · ${escapeHtml(status)}` : "";
  return `<div class="account"><strong class="account-identifier">${escapeHtml(handle ?? did)}</strong><br><small><span class="account-identifier">${identifier}</span>${statusLabel}</small><form method="post" action="${escapeHtml(action)}">${fields}${hidden("did", did)}<button aria-label="${escapeHtml(continueLabel)}">Continue with this account</button></form></div>`;
};

export const accountChooser = ({ accounts, action, fields, prompt }) => {
  const options = accounts
    .map((account) => accountOption(account, action, fields))
    .join("");
  return `<p role="status">${escapeHtml(prompt)}</p>${options}`;
};
