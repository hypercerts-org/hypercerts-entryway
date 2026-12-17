import {
  renderIncoming,
  renderIncomingOutcome,
} from "#entryway-ssr/external-migration";

/** Incoming-migration pages use the settings shell. */
export const incomingLayout = { layout: "settings" };

/** The start page, or the saved arrival's status and the actions that are
 * honest for its state. */
export const renderIncomingPage = (csrf, summary, otpPolicy) =>
  renderIncoming({
    csrf,
    summary,
    otpLength: otpPolicy.length,
    otpCharset: otpPolicy.charset,
  }).body;

/**
 * A refused request, with the saved user's own arrival when preparation
 * attached it.
 * @param {string} message
 * @param {boolean} recovery
 * @param {{ operationId: string; version: number } | null} [existing]
 */
export const renderFailure = (message, recovery, existing = null) =>
  renderIncomingOutcome({ failure: { message, recovery }, existing }).body;

/** Result pages. Secret values appear only on the page that issues them. */
export const renderResult = (fields, secret) =>
  renderIncomingOutcome({
    result: {
      fields: Object.entries(fields).map(([name, value]) => [
        name,
        typeof value === "string" ? value : JSON.stringify(value),
      ]),
      secret,
    },
  }).body;
