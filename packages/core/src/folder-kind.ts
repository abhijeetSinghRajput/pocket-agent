/** Folders the New chat picker shows with their own icon, as the PC's file manager does. */
export type FolderKind =
  'home' | 'drive' | 'onedrive' | 'desktop' | 'downloads' | 'documents' | 'pictures' | 'music' | 'videos';

/** Each kind's tile colour, behind a white glyph (the same in light and dark). */
export const FOLDER_KIND_COLOR: Record<FolderKind, string> = {
  home: '#d9622b',
  drive: '#64748b',
  onedrive: '#1a73d1',
  desktop: '#0e87a8',
  downloads: '#17864f',
  documents: '#52709a',
  pictures: '#2b7de0',
  music: '#d6455d',
  videos: '#8250df',
};

const BY_NAME: Record<string, FolderKind> = {
  desktop: 'desktop',
  downloads: 'downloads',
  documents: 'documents',
  pictures: 'pictures',
  music: 'music',
  videos: 'videos',
  // macOS
  movies: 'videos',
};

const named = (name: string) => (Object.hasOwn(BY_NAME, name) ? (BY_NAME[name] ?? null) : null);

const HOME = /^(?:[a-z]:\/users\/[^/]+|\/users\/[^/]+|\/home\/[^/]+|\/root)$/;
// "OneDrive", "OneDrive - Company"
const ONEDRIVE = /^onedrive(?: - .+)?$/;

/**
 * Which special folder a path is, or null for an ordinary one. Only the user's own folders count: directly
 * in their home, or in its OneDrive (where Windows moves Desktop, Documents and Pictures when it backs them
 * up). A project's own "documents" folder stays a plain folder.
 */
export function folderKind(path: string): FolderKind | null {
  const p = path.replace(/\\/g, '/').toLowerCase();
  if (p === '/' || /^[a-z]:\/?$/.test(p)) return 'drive';
  const clean = p.replace(/\/+$/, '');
  if (HOME.test(clean)) return 'home';
  const cut = clean.lastIndexOf('/');
  const name = clean.slice(cut + 1);
  const parent = clean.slice(0, cut);
  if (HOME.test(parent)) return ONEDRIVE.test(name) ? 'onedrive' : named(name);
  const up = parent.lastIndexOf('/');
  if (ONEDRIVE.test(parent.slice(up + 1)) && HOME.test(parent.slice(0, up))) return named(name);
  return null;
}
