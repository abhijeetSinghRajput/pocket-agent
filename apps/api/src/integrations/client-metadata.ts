import { CLIENT_LOGO_PATH, CLIENT_METADATA_PATH } from '@pocket-agent/core';

/**
 * Pocket Agent's Client ID Metadata Document (draft-ietf-oauth-client-id-metadata-document): who signs in when
 * a user connects a server whose authorization server takes CIMD clients (Vercel MCP). Its URL is the
 * `client_id`; the one redirect is this API's sign-in callback, so the code still comes here and goes to the
 * user's PC exactly as with a registered client. A public client: PKCE, no secret.
 */
export function clientMetadata(publicApiUrl: string) {
  const at = (path: string) => new URL(path, publicApiUrl).toString();
  return {
    client_id: at(CLIENT_METADATA_PATH),
    client_name: 'Pocket Agent',
    client_uri: 'https://pocket-agent-coral.vercel.app',
    logo_uri: at(CLIENT_LOGO_PATH),
    redirect_uris: [at('/integrations/oauth/callback')],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}
