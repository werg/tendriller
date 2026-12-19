import { defineStandardBuild } from '@tendriller/kit/page-build';
import { existsSync } from 'node:fs';
import { catalog } from './gui-catalog.mjs';

const assets=new Set(['chronolog-os.webp','chronolog-icon.png','wallpaper-light.webp','wallpaper-dark.webp','AGENTS.md','desktop-agent.json']);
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
// The shipped OS image digest (os-update.mjs), once `npm run desktop:os-image` wrote it.
if (existsSync(new URL('./os-image.json', import.meta.url))) assets.add('os-image.json');
// sim/: the simulation worker, bundled alone with the kit's rollback runtime
export const pageBuild = defineStandardBuild({label:'Chronolog Desktop',sharedRuntime:true,modules:['sim'],copy:[...assets]});
