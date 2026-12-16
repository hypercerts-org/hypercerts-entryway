/** The client metadata URLs this process trusts. Without an explicit list it
 * is the one client served from OAUTH_CLIENT_URL. */
export function trustedClientIds(config) {
  return (
    config.trustedClientIds ?? [`${config.clientUrl}/client-metadata.json`]
  );
}
