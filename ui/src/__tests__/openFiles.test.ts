import { describe, it, expect, beforeEach } from 'vitest';
import { fileUrl, readOpenFilesInBrowser, setOpenFilesInBrowser, OPEN_FILES_IN_BROWSER_KEY } from '../openFiles';
import { preferences } from '../preferences';

describe('fileUrl', () => {
  it('makes an absolute path a file:// URL, each segment escaped', () => {
    expect(fileUrl('/Users/me/a b/c#1.md')).toBe('file:///Users/me/a%20b/c%231.md');
    expect(fileUrl('/tmp/x.html')).toBe('file:///tmp/x.html');
  });
  it('refuses anything not absolute', () => {
    expect(fileUrl('~/notes.md')).toBeNull();
    expect(fileUrl('src/a.ts')).toBeNull();
  });
});

describe('open files in browser preference', () => {
  beforeEach(() => preferences.removeItem(OPEN_FILES_IN_BROWSER_KEY));
  it('is on by default', () => expect(readOpenFilesInBrowser()).toBe(true));
  it('can be turned off and on', () => {
    setOpenFilesInBrowser(false);
    expect(readOpenFilesInBrowser()).toBe(false);
    setOpenFilesInBrowser(true);
    expect(readOpenFilesInBrowser()).toBe(true);
  });
});
