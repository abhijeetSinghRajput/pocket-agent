import type { CallToolResult } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { parseWhoAmI, whoAmIFor } from '../src/integrations/who-am-i.js';

const text = (v: unknown): CallToolResult => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] });

describe('who signed in, asked of the server itself', () => {
  it('reads Vercel, Notion, Supabase, Neon and Netlify answers', () => {
    expect(parseWhoAmI(whoAmIFor('vercel')!, text({ user: { email: 'a@x.io', name: null, username: 'a-1', avatar: null } }))).toEqual({
      display: 'a@x.io',
      profile: { email: 'a@x.io' },
    });
    expect(parseWhoAmI(whoAmIFor('notion')!, text({ workspace: { name: 'Acme' }, user: { name: 'Ann', email: 'ann@acme.io' } }))).toEqual({
      display: 'ann@acme.io',
      profile: { name: 'Ann', email: 'ann@acme.io' },
    });
    expect(parseWhoAmI(whoAmIFor('supabase')!, text({ organizations: [{ id: 'x', name: "ann's Org" }] }))).toEqual({ display: "ann's Org" });
    expect(parseWhoAmI(whoAmIFor('neon')!, text({ data: [{ id: 'org-1', name: 'Pocket Agent' }] }))).toEqual({ display: 'Pocket Agent' });
    // Netlify answers with a JSON string inside the text part.
    const netlify = JSON.stringify({ email: 'n@x.io', full_name: null, avatar_url: 'https://g.example/a.png' });
    expect(parseWhoAmI(whoAmIFor('netlify')!, text(netlify))).toEqual({ display: 'n@x.io', profile: { email: 'n@x.io', avatarUrl: 'https://g.example/a.png' } });
  });

  it('falls back along the display paths, and says nothing for an error or an unknown server', () => {
    expect(parseWhoAmI(whoAmIFor('vercel')!, text({ user: { email: null, username: 'only-name' } }))).toEqual({ display: 'only-name' });
    expect(parseWhoAmI(whoAmIFor('vercel')!, { ...text({ user: {} }), isError: true })).toBeNull();
    expect(parseWhoAmI(whoAmIFor('vercel')!, text('not json'))).toBeNull();
    expect(whoAmIFor('remote:vercel')?.tool).toBe('get_auth_user');
    // A server added by address stores `remote:<host>` as its provider (this PC's Vercel, Netlify, Neon, Supabase).
    expect(whoAmIFor('remote:mcp.vercel.com')?.tool).toBe('get_auth_user');
    expect(whoAmIFor('remote:mcp.netlify.com')?.tool).toBe('netlify-user-services-reader');
    expect(whoAmIFor('remote:mcp.neon.tech')?.tool).toBe('list_organizations');
    expect(whoAmIFor('remote:mcp.supabase.com')?.tool).toBe('list_organizations');
    expect(whoAmIFor('remote:mcp.firecrawl.dev')).toBeNull();
    expect(whoAmIFor('firecrawl')).toBeNull();
    expect(whoAmIFor(null)).toBeNull();
  });
});
