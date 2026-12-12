// These functions are also pinned into the consuming reducer. Keep them closed
// over their arguments so an arbitrary shell command cannot impersonate a build.
export function planBuild(d, hash) {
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

export function buildPackage(d, hash, wasm) {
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
export function publicationPlan(drv, build, size, prefix) {
  if (!/^[a-f0-9]{64}$/.test(build) || !Number.isSafeInteger(size) || size < 1 || size > 1048576 ||
      !['/system','/shared/packages'].includes(prefix)) return null;
  const chunkSize = 24 * 1024;
  const paths = Array.from({length:Math.ceil(size/chunkSize)}, (_,i) => prefix+'/pkg-'+build+'-'+i);
  if (!drv.sourcePath) return { paths, chunkSize };
  if (!/^\/[A-Za-z0-9_./-]{1,240}$/.test(drv.sourcePath) || drv.sourcePath.includes('..')) return null;
  const source = '/mnt'+drv.sourcePath;
  return {
    paths, chunkSize,
    cmd:'sha256sum '+source+' && cat '+paths.map(path=>'/mnt'+path).join(' ')+' | sha256sum',
    stdout:drv.sourceSha256+'  '+source+'\n'+build+'  -',
  };
}
