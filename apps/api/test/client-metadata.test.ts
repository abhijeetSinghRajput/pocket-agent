import { describe, expect, it } from 'vitest';
import { clientMetadata } from '../src/integrations/client-metadata.js';

describe("Pocket Agent's Client ID Metadata Document", () => {
  it('is its own client_id, a public client whose one redirect is this API’s callback', () => {
    const m = clientMetadata('https://pocket-agent-api.onrender.com');
    expect(m.client_id).toBe('https://pocket-agent-api.onrender.com/oauth/client-metadata.json');
    expect(m.redirect_uris).toEqual(['https://pocket-agent-api.onrender.com/integrations/oauth/callback']);
    expect(m.logo_uri).toBe('https://pocket-agent-api.onrender.com/oauth/pocket-agent-logo.png');
    expect(m).toMatchObject({
      client_name: 'Pocket Agent',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(JSON.stringify(m)).not.toMatch(/secret/i);
  });
});
