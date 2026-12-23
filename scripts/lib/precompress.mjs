// A brotli copy beside each module, at the strongest level: made once at build time and sent as it
// is (server/src/runtime-assets.ts), where the edge would compress on every response, and weakly.

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const compress = promisify(brotliCompress);

/** Write `<file>.br` beside every `.mjs` file under `directory`. @param {string} directory */
export async function precompress(directory) {
  const names = await readdir(directory, { recursive: true });
  await Promise.all(names.filter(name => name.endsWith('.mjs')).map(async name => {
    const path = join(directory, name);
    const bytes = await readFile(path);
    await writeFile(`${path}.br`, await compress(bytes, { params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    } }));
  }));
}
