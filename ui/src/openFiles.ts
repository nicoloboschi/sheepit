// Where a file you click in a pane opens: in that pane's own browser as a
// `file://` page (the default), or in System's Files panel. Settings → Appearance.
import { preferences } from './preferences';

export const OPEN_FILES_IN_BROWSER_KEY = 'sheepit:open-files-in-browser';
export const readOpenFilesInBrowser = (): boolean => preferences.getItem(OPEN_FILES_IN_BROWSER_KEY) !== 'off';
export function setOpenFilesInBrowser(on: boolean): void {
  preferences.setItem(OPEN_FILES_IN_BROWSER_KEY, on ? 'on' : 'off');
}

/** `/a b/c#1.md` → `file:///a%20b/c%231.md`. Null for anything not absolute:
 *  expand `~/…` first (the home folder is the server's, see handleFileLink). */
export function fileUrl(path: string): string | null {
  if (!path.startsWith('/')) return null;
  return 'file://' + path.split('/').map(encodeURIComponent).join('/');
}
