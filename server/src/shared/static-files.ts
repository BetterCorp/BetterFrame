import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Return only regular files contained in the static root, including after symlink resolution. */
export function resolveStaticFile(root: string, requestedPath: string): string | null {
  const contained = (base: string, target: string) => {
    const path = relative(base, target);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  const target = resolve(root, requestedPath);
  if (!contained(resolve(root), target)) return null;
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    return contained(realRoot, realTarget) && statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}
