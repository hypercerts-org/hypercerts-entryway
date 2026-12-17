// The Atmosphere hand-off on the sign-in page: the element ids that
// EmailForm.svelte renders and the page script looks up. Both import this one
// definition, so they cannot drift apart.
export const ATMOSPHERE_IDS = {
  emailForm: "email-login",
  emailInput: "email",
  handleForm: "atmosphere-login",
  handleInput: "atmosphere-handle",
  divider: "atmosphere-divider",
  toggle: "atmosphere-toggle",
} as const;

// The page works without this script: the handle form is rendered visible
// below the email form and posts to the hand-off route. With it, the handle
// form is hidden behind the toggle, which switches between the two modes.
const TOGGLE_SCRIPT = `(function(){var ids=${JSON.stringify(ATMOSPHERE_IDS)};var byId=function(id){return document.getElementById(id)};var emailForm=byId(ids.emailForm);var email=byId(ids.emailInput);var handleForm=byId(ids.handleForm);var handle=byId(ids.handleInput);var divider=byId(ids.divider);var toggle=byId(ids.toggle);if(!emailForm||!email||!handleForm||!handle||!divider||!toggle)return;var atmosphere=false;var apply=function(){emailForm.hidden=atmosphere;handleForm.hidden=!atmosphere;divider.hidden=atmosphere;toggle.textContent=atmosphere?"Sign in with email":"Sign in with Atmosphere"};apply();toggle.hidden=false;toggle.addEventListener("click",function(){atmosphere=!atmosphere;apply();(atmosphere?handle:email).focus()})})();`;

/** The inline script that switches between email and handle sign-in. */
export function atmosphereToggleScript(nonce: string): string {
  return `<script nonce="${nonce}">${TOGGLE_SCRIPT}</script>`;
}
