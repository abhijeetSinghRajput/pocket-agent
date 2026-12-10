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

describe('PC templates from the registry', () => {
  it('reproduce everything recorded before the registry', () => {
    expect(current()).toEqual(baseline);
  });

  it.each(Object.keys(baseline))('%s is unchanged', (key) => {
    expect(current()[key]).toEqual(baseline[key]);
  });

  it('build fresh arrays (a caller changing one never changes the registry)', () => {
    const a = cat.TEMPLATES['gmail']!.build({});
    (a.sensitive as string[]).push('x');
    expect(cat.TEMPLATES['gmail']!.build({}).sensitive).not.toContain('x');
  });

  it('do not build planned connectors yet', () => {
    expect(cat.TEMPLATES['google_calendar']).toBeUndefined();
  });
});
