// Comparing paths from different sources. On Windows, node and herdr write `C:\a\b`, git writes `C:/a/b`,
// and case doesn't count. Compare folders with these, not with startsWith. Pure; `win` is for the tests.
const WIN = process.platform === "win32";

/** A path with forward slashes. A POSIX path is unchanged: a backslash is legal in its names. */
export const posix = (p: string, win = WIN) => (win ? p.replace(/\\/g, "/") : p);

/** One spelling for each folder, to compare or to key a set by. Not a path to open. */
export const pathKey = (p: string, win = WIN) => {
  const k = posix(p, win).replace(/\/+$/, "");
  return win ? k.toLowerCase() : k;
};

/** Whether a path is the folder itself or something under it. */
export function within(dir: string, path: string, win = WIN): boolean {
  const d = pathKey(dir, win), p = pathKey(path, win);
  return p === d || p.startsWith(`${d}/`);
}

/** The name Claude Code gives a working directory's folder under `projects`. */
export const projectDirName = (cwd: string, win = WIN) => cwd.replace(win ? /[\\/:.]/g : /[/.]/g, "-");
