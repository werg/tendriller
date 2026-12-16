import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { desktopHome } from './desktop-project.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');

// The owner may still be receiving the operation when the shell reopens.
// Preserve exactly what was sent. Never submit the file on recovery.
function save(dir, file, record) {
  mkdirSync(dir,{recursive:true,mode:0o700});
  const tmp=join(dir,randomUUID()+'.tmp');
  try {
    writeFileSync(tmp,JSON.stringify(record)+'\n',{flag:'wx',mode:0o600,flush:true});
    linkSync(tmp,file); // Keep a previous attempt if an ID ever repeats.
    if (process.platform!=='win32') {
      const fd=openSync(dir,'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  } finally { rmSync(tmp,{force:true}); }
}

export function recoveryStore(session) {
  const {applicationId}=session;
  const scope = session.scopeOperationId?.bind(session);
  if (!applicationId || typeof scope!=='function') return;
  const dir=join(desktopHome(),'pending',hash(applicationId));
  return {
    async list() {
      const records=[];
      const names=await readdir(dir).catch(error=>{ if(error.code==='ENOENT') return []; throw error; });
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
        const file=join(dir,name);
        let entry;
        try { entry=JSON.parse(await readFile(file,'utf8')); }
        catch (error) { if (error.code==='ENOENT') continue; throw error; }
        if (entry.applicationId===applicationId && entry.scopedId===scope(entry.operationId))
          records.push({operationId:entry.operationId,id:entry.id,file});
      }
      return records;
    },
    record({operationId,pid,win,submission}) {
      if (!pid || !win?.id || !operationId || submission?.operationId!==operationId)
        throw Error('Missing foreground operation identity.');
      const scopedId=scope(operationId);
      const file=join(dir,hash(scopedId)+'.json');
      save(dir,file,{applicationId,operationId,scopedId,pid,id:win.id,order:win.order,submission});
      return {file,remove:()=>rmSync(file,{force:true})};
    },
  };
}
