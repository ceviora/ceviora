import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * build の前に scripts/generate-third-party-licenses.mjs が作るファイル。認証なしで配られる public/ には置かず、
 * dist/（Docker の runner にも入る）に置いて、ログインした利用者だけが /api/licenses で読む。
 */
export const LICENSES_FILENAME = 'third-party-licenses.txt';

export const licensesPath = (cwd: string = process.cwd()) =>
  join(cwd, 'dist', LICENSES_FILENAME);

/** 生成済みか。dev で一度も build していないときは false。 */
export async function licensesGenerated(
  path: string = licensesPath()
): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 生成済みなら本文、無ければ null。 */
export async function readLicenses(
  path: string = licensesPath()
): Promise<string | null> {
  try {
    return await readFile(/*turbopackIgnore: true*/ path, 'utf8');
  } catch {
    return null;
  }
}
