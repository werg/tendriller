// A brotli copy beside each module and engine, at the strongest level: made once at build time and sent as it
// is (server/src/runtime-assets.ts), where the edge would compress on every response, and weakly.

import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';

const compress = promisify(brotliCompress);

/** Write `<path>.br` beside each of `paths`. */
export async function precompress(paths: string[]): Promise<void> {
  await Promise.all(paths.map(async path => {
    const bytes = await readFile(path);
    await writeFile(`${path}.br`, await compress(bytes, { params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_MODE]: path.endsWith('.wasm') ? constants.BROTLI_MODE_GENERIC : constants.BROTLI_MODE_TEXT,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    } }));
  }));
}
