// These functions are also pinned into the consuming reducer. Keep them closed
// over their arguments so an arbitrary shell command cannot impersonate a build.

/**
 * A build recipe (`tendriller/build-recipe/v2`).
 */
export interface BuildRecipe {
  format: 'tendriller/build-recipe/v2';
  name: string;
  title: string;
  sourcePath: string;
  sourceSha256: string;
  kind: 'rgba-wasm' | 'wasi-cli';
  language: 'c' | 'wat';
  compiler: { tool: string } | undefined;
  optimizer: 'portable-v2';
  display: { width: number; height: number; stateBytes: number; buttons: unknown };
}

export interface BuildPlan {
  dir: string;
  cmd: string;
  src: string;
  out: string;
}

export interface PublicationPlan {
  paths: string[];
  chunkSize: number;
  cmd?: string;
  stdout?: string;
}

/**
 * The commands of a recipe's build, or null when the recipe is not one this builds.
 * @param d Checked field by field.
 * @param hash The recipe's sha256.
 */
export function planBuild(d: BuildRecipe | null | undefined, hash: string): BuildPlan | null {
  if (
    d?.format !== 'tendriller/build-recipe/v2' ||
    !/^[a-z][a-z0-9-]{0,43}$/.test(d.name) ||
    !/^\/[A-Za-z0-9_./-]{1,240}$/.test(d.sourcePath) ||
    d.sourcePath.includes('..') ||
    !/^[a-f0-9]{64}$/.test(d.sourceSha256) ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    !['rgba-wasm', 'wasi-cli'].includes(d.kind) ||
    !['c', 'wat'].includes(d.language) ||
    d.compiler?.tool !== (d.language === 'c' ? 'wcc' : 'wasm-tools') ||
    d.optimizer !== 'portable-v2' ||
    typeof d.title !== 'string' ||
    d.title.length > 48
  )
    return null;
  const dir = '/shared/builds/' + hash;
  const src = '/mnt' + d.sourcePath;
  const out = '/mnt' + dir + '/' + d.name + '.wasm';
  const compiler =
    d.language === 'wat' ? 'wasm-tools parse' : d.kind === 'rgba-wasm' ? 'wcc --entry-point=step' : 'wcc';
  const cmd =
    'mkdir -p /mnt' +
    dir +
    ' && ' +
    compiler +
    ' ' +
    src +
    ' -o ' +
    out +
    ' && wasm-tools validate ' +
    out +
    ' && sha256sum ' +
    src +
    ' ' +
    out;
  return { dir, cmd, src, out };
}

/**
 * The installed package's JSON text.
 */
export function buildPackage(d: BuildRecipe, hash: string, wasm: unknown): string {
  const { width, height, stateBytes, buttons } = d.display;
  return (
    JSON.stringify({
      format: 'chronolog/rgba-wasm/v1',
      name: d.name,
      title: d.title,
      width,
      height,
      stateBytes,
      buttons,
      recipe: hash,
      language: d.language,
      wasm,
    }) + '\n'
  );
}

// Used by both the writer and the log. Bind the actual ordered package bytes
// and the source to the installation in a single derived read.
/**
 * @param build The package bytes' sha256.
 */
export function publicationPlan(
  drv: { sourcePath?: string; sourceSha256?: string },
  build: string,
  size: number,
  prefix: string,
): PublicationPlan | null {
  if (!/^[a-f0-9]{64}$/.test(build) || !Number.isSafeInteger(size) || size < 1 || size > 1048576 ||
      !['/system', '/shared/packages'].includes(prefix)) return null;
  const chunkSize = 24 * 1024;
  const paths = Array.from({ length: Math.ceil(size / chunkSize) }, (_, i) => prefix + '/pkg-' + build + '-' + i);
  if (!drv.sourcePath) return { paths, chunkSize };
  if (!/^\/[A-Za-z0-9_./-]{1,240}$/.test(drv.sourcePath) || drv.sourcePath.includes('..')) return null;
  const source = '/mnt' + drv.sourcePath;
  return {
    paths,
    chunkSize,
    cmd: 'sha256sum ' + source + ' && cat ' + paths.map(path => '/mnt' + path).join(' ') + ' | sha256sum',
    stdout: drv.sourceSha256 + '  ' + source + '\n' + build + '  -',
  };
}
