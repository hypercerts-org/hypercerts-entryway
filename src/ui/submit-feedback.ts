/**
 * Feedback for a form that has been submitted: while that submission is in
 * flight every other submit on the page is blocked, every submit button is
 * disabled, and the button that was pressed shows a spinner with its
 * `data-busy-label` text. The buttons are disabled in a timer because a button
 * disabled during the submit event is left out of the form data, which would
 * drop its name and value (a consent decision, say); the browser builds the
 * form data before the timer runs. A page restored from the back-forward cache
 * gets its buttons back.
 */
export function installSubmitFeedback(
  doc: Document,
  win: {
    setTimeout: typeof setTimeout;
    addEventListener: typeof addEventListener;
  },
): void {
  const controls = () =>
    doc.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
      'button[type="submit"], button:not([type]), input[type="submit"]',
    );
  const original = new Map<HTMLButtonElement | HTMLInputElement, string>();
  let inFlight = false;

  const restore = () => {
    for (const [control, html] of original) {
      if (control instanceof HTMLInputElement) control.value = html;
      else control.innerHTML = html;
      control.removeAttribute("aria-busy");
      control.disabled = false;
    }
    original.clear();
    inFlight = false;
  };

  win.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) restore();
  });

  doc.addEventListener("submit", (event) => {
    // Another script on the page owns this submit (a guard that validates
    // first, a step change): leave it alone.
    if (event.defaultPrevented) return;
    const form = event.target as HTMLElement | null;
    if (!form || form.tagName !== "FORM") return;
    if (inFlight) {
      event.preventDefault();
      return;
    }
    inFlight = true;
    const submitter = (event as SubmitEvent).submitter as HTMLElement | null;
    win.setTimeout(() => {
      for (const control of controls()) {
        original.set(
          control,
          control instanceof HTMLInputElement
            ? control.value
            : control.innerHTML,
        );
        if (control === submitter) {
          control.setAttribute("aria-busy", "true");
          const label = control.getAttribute("data-busy-label");
          if (label) {
            if (control instanceof HTMLInputElement) control.value = label;
            else control.textContent = label;
          }
        }
        control.disabled = true;
      }
    }, 0);
  });
}

/**
 * The feedback as a script tag under a nonce. `page()` adds it to every
 * sign-in shell page; a page that renders through `renderExperiencePage`
 * directly appends it itself.
 */
export function submitFeedbackScript(nonce: string): string {
  return `<script nonce="${nonce}">(${installSubmitFeedback.toString()})(document, window)</script>`;
}
