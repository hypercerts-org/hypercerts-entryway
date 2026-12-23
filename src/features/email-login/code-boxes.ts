/**
 * The sign-in code boxes' enhancement. One native input holds the code (so
 * autofill, paste and the accessible name stay), and the stylesheet draws a
 * box per character under it. This marks the box at the caret as the active
 * one, hides the placeholder of each box that holds a character, and submits
 * the verify form once, through requestSubmit, when an input event leaves the
 * code complete. The marking also runs once on load and on focus and pointer
 * or key events, but none of those submits: a field a browser restored full
 * never sends an old code by itself. Without it the native maxlength, pattern
 * and required attributes still apply.
 *
 * Ships to the browser as compiled source, so it must stay self-contained.
 */
export function installCodeBoxes(doc: Document): void {
  const boxes = doc.querySelector<HTMLElement>(".code-boxes");
  const input = boxes?.querySelector<HTMLInputElement>("input");
  if (!boxes || !input) return;
  const cells = Array.from(doc.querySelectorAll<HTMLElement>(".otp-cell"));
  const form = input.form;
  if (!form || typeof form.requestSubmit !== "function") return;
  // The complete code submits as if Verify had been pressed, so the page's
  // button feedback shows on it.
  const verify = form.querySelector<HTMLElement>('button[type="submit"]');
  boxes.setAttribute("data-enhanced", "");
  let submitted: string | null = null;
  const mark = (event?: Event) => {
    const value = input.value;
    let caret = input.selectionStart;
    if (caret === null) caret = value.length;
    const active = doc.activeElement === input;
    cells.forEach((cell, index) => {
      if (index < value.length) cell.setAttribute("data-filled", "");
      else cell.removeAttribute("data-filled");
      if (active && index === Math.min(caret, value.length))
        cell.setAttribute("data-active", "");
      else cell.removeAttribute("data-active");
    });
    if (value.length !== cells.length) submitted = null;
    else if (event?.type === "input" && submitted !== value) {
      submitted = value;
      form.requestSubmit(verify);
    }
  };
  for (const type of ["input", "focus", "blur", "click", "keyup", "select"])
    input.addEventListener(type, mark);
  mark();
}

/** The enhancement as inline script source, for the page's own script tag. */
export function codeBoxesScript(): string {
  return `(${installCodeBoxes.toString()})(document)`;
}
