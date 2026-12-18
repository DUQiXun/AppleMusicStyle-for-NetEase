// Rebundle the checked-out controller and a synthetic host; tests use no network or account.
import {build} from 'esbuild';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=fileURLToPath(new URL('../',import.meta.url)), tmp=await mkdtemp(path.join(tmpdir(),'ams-mix-'));
try {
 const support=path.join(root,'test/public-mix/support');
 const outs=[];
 for(const entry of ['controller.test','repeat.test','pcm-edge.test']){
 const out=path.join(tmp,entry+'.mjs');outs.push(out);
 const stubs={store:'stub-store', 'play-mode-bridge':'stub-bridge',tempo:'stub-media',seam:'stub-media',
  vocal:'stub-media',api:'stub-media','background-step-receipt.js':'stub-background-receipt'};
 await build({entryPoints:[path.join(root,'test/public-mix',entry+'.ts')],outfile:out,
  bundle:true,format:'esm',platform:'node',target:'node20',plugins:[{name:'synthetic-host',setup(b){
   b.onResolve({filter:/^\.\//},a=>{
    const k=a.path.slice(2);if(entry==='repeat.test' && k==='play-mode-bridge')return null;return path.dirname(a.importer)===path.join(root,'src/ncm') && Object.hasOwn(stubs,k)
     ? {path:path.join(support,stubs[k]+'.ts')}:null;
   });
  }}]});
 }
 process.exitCode=spawnSync(process.execPath,['--test',...outs],{stdio:'inherit'}).status??1;
} finally { await rm(tmp,{recursive:true,force:true}); }
