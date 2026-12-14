import { defineStandardBuild } from '@tendriller/kit/page-build';
import { catalog } from './gui-catalog.mjs';

const assets=new Set(['chronolog-os.webp','chronolog-icon.png','wallpaper-light.webp','wallpaper-dark.webp']);
for (const {id,parts,engine,licenses,source,profile} of catalog) {
  assets.add(id+'.json');
  if (profile) assets.add(profile+'.json');
  for (let i=0;i<parts;i++) assets.add(id+'-'+i+'.json');
  if (engine) {
    assets.add(engine+'.mjs');
    assets.add(engine+'.json');
  }
  if (licenses) assets.add(licenses+'.json');
  if (source) assets.add(source+'.json');
}
// sim/: the simulation worker, bundled alone with the kit's rollback runtime
export const pageBuild = defineStandardBuild({label:'Chronolog Desktop',sharedRuntime:true,modules:['sim'],copy:[...assets]});
