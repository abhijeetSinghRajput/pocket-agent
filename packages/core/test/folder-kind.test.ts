import { describe, expect, it } from 'vitest';
import { folderKind } from '../src/index.js';

describe('folderKind', () => {
  it.each([
    ['C:\\Users\\abhi', 'home'],
    ['C:\\Users\\abhi\\Desktop', 'desktop'],
    ['c:\\users\\abhi\\downloads\\', 'downloads'],
    ['C:\\Users\\abhi\\OneDrive', 'onedrive'],
    ['C:\\Users\\abhi\\OneDrive\\Pictures', 'pictures'],
    ['C:\\Users\\abhi\\OneDrive - Acme\\Documents', 'documents'],
    ['/Users/abhi/Movies', 'videos'],
    ['/home/abhi/Music', 'music'],
    ['/root/Videos', 'videos'],
    ['C:\\', 'drive'],
    ['D:', 'drive'],
    ['/', 'drive'],
  ])('%s is %s', (path, kind) => expect(folderKind(path)).toBe(kind));

  it.each([
    'C:\\Users\\abhi\\Desktop\\app\\documents',
    'D:\\Downloads',
    'C:\\Users\\abhi\\projects',
    'C:\\Users\\abhi\\constructor',
    'C:\\Users',
    '',
  ])('%s is an ordinary folder', (path) => expect(folderKind(path)).toBeNull());
});
