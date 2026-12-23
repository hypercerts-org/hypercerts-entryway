// Progressive enhancement for the signup form's handle field: a debounced
// availability check, a domain suffix that hides once a full handle is typed,
// and a "Generate random handle" button that picks a free handle in the
// browser. Without it the form still works: the server checks the handle on
// submit, a full handle is accepted beside the suffix, and the button posts
// to /auth/generate-handle.
//
import { RANDOM_HANDLE } from "../../accounts/handle-mode.js";

// The script contains no backslashes, so it can sit in a plain template
// literal. The only placeholders are the generated-label constants, shared
// with the server's generator.
const SCRIPT = `(function () {
  var input = document.getElementById("handle");
  var status = document.getElementById("handle-status");
  var url = input && input.getAttribute("data-check-url");
  if (!input || !status || !url || !window.fetch || !window.AbortController) return;
  var randomButton = document.getElementById("random-handle");
  var suffix = document.getElementById("handle-suffix");
  var submit = document.getElementById("signup-submit");
  // The page's own reason for a disabled Create button (no data server), a
  // refusal of the current value, and a submission in flight each keep it
  // disabled; nothing else does.
  var locked = Boolean(submit && submit.disabled);
  var blocked = false;
  var inFlight = false;
  var timer = null;
  var pending = null;

  function updateSubmit() {
    if (submit) submit.disabled = locked || blocked || inFlight;
  }

  function updateSuffix() {
    if (!suffix) return;
    if (input.value.indexOf(".") === -1) suffix.removeAttribute("hidden");
    else suffix.setAttribute("hidden", "");
  }
  var LEADING = "${RANDOM_HANDLE.leadingCharacters}";
  var CHARACTERS = "${RANDOM_HANDLE.characters}";
  var MIN_LENGTH = ${RANDOM_HANDLE.minLength};
  var MAX_LENGTH = ${RANDOM_HANDLE.maxLength};

  function show(message, state) {
    status.textContent = message;
    // The state is a class, as on ePDS, so an ePDS stylesheet colours it too.
    status.className = "status" + (state ? " " + state : "");
    blocked = state === "unavailable" || state === "invalid";
    if (blocked) {
      input.setAttribute("aria-invalid", "true");
    } else {
      input.removeAttribute("aria-invalid");
    }
    updateSubmit();
  }

  function cancel() {
    clearTimeout(timer);
    if (pending) {
      pending.cancelled = true;
      pending.abort();
    }
    pending = null;
  }

  // Resolves to "available", "unavailable", "invalid", "limited" or "unknown".
  function check(value) {
    cancel();
    var controller = new AbortController();
    pending = controller;
    var timeout = setTimeout(function () { controller.abort(); }, 5000);
    return fetch(url + "&handle=" + encodeURIComponent(value), {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal
    }).then(function (response) {
      if (response.status === 429) return "limited";
      if (response.status === 400) return "invalid";
      if (!response.ok) return "unknown";
      return response.json().then(function (body) {
        if (body && body.available === true) return "available";
        return body && body.reason === "invalid" ? "invalid" : "unavailable";
      });
    }).then(function (result) {
      clearTimeout(timeout);
      if (pending === controller) pending = null;
      // An answer that arrives after the user moved on is stale.
      return controller.cancelled ? "aborted" : result;
    }, function (error) {
      clearTimeout(timeout);
      if (pending === controller) pending = null;
      return controller.cancelled ? "aborted" : "unknown";
    });
  }

  var MESSAGES = {
    available: "✓ Available!",
    unavailable: "✗ Not available.",
    invalid: "Use 3 to 18 letters, numbers or hyphens. A hyphen cannot start or end the name.",
    limited: "Too many checks. Wait a moment and try again.",
    unknown: "Could not check availability."
  };

  function report(result) {
    if (result === "aborted") return;
    show(MESSAGES[result], result);
  }

  input.addEventListener("input", function () {
    var value = input.value.trim().toLowerCase();
    cancel();
    updateSuffix();
    if (randomButton && !inFlight) randomButton.disabled = false;
    if (!value) {
      show("", "");
      return;
    }
    show("Checking…", "checking");
    timer = setTimeout(function () {
      check(value).then(report);
    }, 400);
  });

  function pick(length) {
    var limit = 256 - (256 % length);
    var buffer = new Uint8Array(1);
    for (;;) {
      window.crypto.getRandomValues(buffer);
      if (buffer[0] < limit) return buffer[0] % length;
    }
  }

  function randomLabel() {
    var length = MIN_LENGTH + pick(MAX_LENGTH - MIN_LENGTH + 1);
    var label = LEADING.charAt(pick(LEADING.length));
    while (label.length < length) label += CHARACTERS.charAt(pick(CHARACTERS.length));
    return label;
  }

  function generate(attemptsLeft) {
    if (attemptsLeft === 0) {
      randomButton.disabled = false;
      show("Could not find a free handle. Try again.", "unknown");
      return;
    }
    var label = randomLabel();
    input.value = label;
    updateSuffix();
    show("Checking…", "checking");
    check(label).then(function (result) {
      if (result === "aborted") return;
      if (result === "unavailable") return generate(attemptsLeft - 1);
      randomButton.disabled = false;
      report(result);
    });
  }

  // The page's submit feedback disables every button after a submission; the
  // Create button must not come back before the page does, and a page
  // restored from the back-forward cache gets its own state back.
  document.addEventListener("submit", function (event) {
    if (event && event.defaultPrevented) return;
    inFlight = true;
    setTimeout(updateSubmit, 0);
  });
  window.addEventListener("pageshow", function (event) {
    if (!event.persisted) return;
    inFlight = false;
    // After the submit feedback has restored the buttons.
    setTimeout(updateSubmit, 0);
  });
  updateSuffix();

  if (randomButton && window.crypto && window.crypto.getRandomValues) {
    randomButton.addEventListener("click", function (event) {
      // Pick here instead of posting to the server fallback.
      event.preventDefault();
      randomButton.disabled = true;
      cancel();
      generate(3);
    });
  }
})();`;

/** The nonce-gated script element for the handle field. */
export const handlePickerScript = (nonce) =>
  `<script nonce="${nonce}">${SCRIPT}</script>`;
