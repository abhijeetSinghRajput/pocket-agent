import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as cat from '../src/integrations/catalog.js';

/**
 * M8.1.4: the PC's templates are built from the shared registry. Everything recorded before the registry
 * (test/fixtures/templates-baseline.json: ids, CLI wording, every build output, the exported constants) must be
 * reproduced exactly.
 */
const baseline = JSON.parse(
  readFileSync(new URL('./fixtures/templates-baseline.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

function current() {
  const t = cat.TEMPLATES;
  const tryBuild = (id: string, o: cat.TemplateOptions) => {
    try {
      return { ok: t[id]!.build(o) };
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
  return JSON.parse(
    JSON.stringify({
      ids: Object.keys(t),
      meta: Object.values(t).map((x) => ({
        id: x.id,
        title: x.title,
        description: x.description,
        needs: x.needs,
      })),
      builds: {
        gmail: tryBuild('gmail', {}),
        gmail2: tryBuild('gmail', { id: 'gmail_2' }),
        github: tryBuild('github', {}),
        github2: tryBuild('github', { id: 'gh_work' }),
        fs: tryBuild('filesystem', { folders: ['C:\\work', 'D:\\x y'] }),
        fs2: tryBuild('filesystem', { id: 'docs', folders: ['/home/a'] }),
        fsNone: tryBuild('filesystem', {}),
        fsEmpty: tryBuild('filesystem', { folders: [] }),
      },
      GMAIL_MCP_URL: cat.GMAIL_MCP_URL,
      GMAIL_SCOPES: cat.GMAIL_SCOPES,
      GMAIL_SENSITIVE: cat.GMAIL_SENSITIVE,
      FILESYSTEM_PACKAGE: cat.FILESYSTEM_PACKAGE,
    }),
  ) as Record<string, unknown>;
}

/** The baseline with exactly the M8.2 change: Google Calendar is a template too (catalog order: after Gmail). */
function withCalendar(): Record<string, unknown> {
  const e = structuredClone(baseline) as Record<string, unknown> & {
    ids: string[];
    meta: { id: string; title: string; description: string; needs: string }[];
  };
  e.ids = ['gmail', 'google_calendar', 'google_search_console', 'firebase_firestore', 'github', 'filesystem'];
  e.meta.splice(1, 0, {
    id: 'google_calendar',
    title: 'Google Calendar',
    description: "Google's official Calendar MCP server. Connect with your Google account.",
    needs: 'google-sign-in',
  });
  // Google Search Console (built into the PC agent, 3.8.0): after Calendar.
  e.meta.splice(2, 0, {
    id: 'google_search_console',
    title: 'Google Search Console',
    description: 'Google Search Console, built into Pocket Agent. Connect with your Google account.',
    needs: 'google-sign-in',
  });
  // Firebase Firestore (signs in with Google like Calendar, PC agent 3.15.9): after Search Console.
  e.meta.splice(3, 0, {
    id: 'firebase_firestore',
    title: 'Firebase Firestore',
    description: "Google's Firestore MCP server. Connect with your Google account.",
    needs: 'google-sign-in',
  });
  return e;
}

describe('PC templates from the registry', () => {
  it('reproduce everything recorded before the registry, plus exactly the Google Calendar template', () => {
    expect(current()).toEqual(withCalendar());
  });

  it.each(Object.keys(baseline))('%s differs from the baseline only by Google Calendar', (key) => {
    expect(current()[key]).toEqual(withCalendar()[key]);
  });

  it('build fresh arrays (a caller changing one never changes the registry)', () => {
    const a = cat.TEMPLATES['gmail']!.build({});
    (a.sensitive as string[]).push('x');
    expect(cat.TEMPLATES['gmail']!.build({}).sensitive).not.toContain('x');
  });

  it('build Google Calendar from the registry (Google sign-in, its scopes, its sensitive tools)', () => {
    expect(cat.TEMPLATES['google_calendar']!.build({})).toEqual({
      id: 'google_calendar',
      name: 'Google Calendar',
      template: 'google_calendar',
      transport: { type: 'http', url: 'https://calendarmcp.googleapis.com/mcp/v1', headers: {} },
      auth: {
        kind: 'google',
        scopes: [
          'https://www.googleapis.com/auth/calendar.events',
          'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
        ],
      },
      sensitive: ['create_event', 'update_event', 'delete_event', 'respond_to_event'],
    });
  });
});
