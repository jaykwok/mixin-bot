import { expect, spyOn, test } from 'bun:test';
import { copyFile, link, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { existsSync } from 'node:fs';
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent';
import { createMemberEnv, memberShell } from '../../src/durable/member-env.ts';
import { tempFixture } from '../helpers/temp.ts';
import { groupScope } from '../../src/core/layout.ts';
import * as pythonToolchain from '../../src/agent/python-toolchain.ts';
import { venvPythonPath } from '../../src/agent/python-toolchain.ts';

/** A path as a bash command takes it on every platform. */
const shellPath=(path:string)=>path.replaceAll(String.fromCharCode(92),'/');

test('string commands run with argv or env shells; the stdin-only WSL launcher is refused with what to install',()=>{
 expect(memberShell({shell:'/bin/bash',args:['-c']})).toEqual({shell:'/bin/bash',args:['-c'],commandTransport:'argv'});
 expect(memberShell({shell:'C:\\Program Files\\Git\\bin\\bash.exe',args:['-c'],commandTransport:'argv'})).toEqual({shell:'C:\\Program Files\\Git\\bin\\bash.exe',args:['-c'],commandTransport:'argv'});
 expect(memberShell({shell:'C:\\Program Files\\Git\\bin\\bash.exe',args:['-c','runner'],commandTransport:'env'})).toEqual({shell:'C:\\Program Files\\Git\\bin\\bash.exe',args:['-c','runner'],commandTransport:'env'});
 expect(()=>memberShell({shell:'C:\\Windows\\System32\\bash.exe',args:['-s'],commandTransport:'stdin'})).toThrow('WSL 启动器');
});

const system32Bash=join(process.env.SystemRoot??'C:\\Windows','System32','bash.exe');
test.skipIf(process.platform!=='win32'||!existsSync(system32Bash))('Pi classifies the System32 launcher as stdin-only, and the member shell refuses it',()=>{
 // Upstream's own classification of the real launcher path (no PATH search, no environment change).
 expect(getShellConfig(system32Bash).commandTransport).toBe('stdin');
 expect(()=>memberShell(getShellConfig(system32Bash))).toThrow('WSL 启动器');
});

// The app execution alias that starts wsl.exe: Pi accepts it as an ordinary argv shell, the member shell does not.
test.skipIf(process.platform!=='win32')('the WindowsApps bash alias is refused like the legacy launcher',()=>{
 expect(()=>memberShell({shell:'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe',args:['-c']})).toThrow('WSL 启动器');
 expect(memberShell({shell:'C:\\tools\\WindowsAppsKit\\bash.exe',args:['-c']}).shell).toBe('C:\\tools\\WindowsAppsKit\\bash.exe');
 const alias=join(process.env.LOCALAPPDATA??'','Microsoft','WindowsApps','bash.exe');
 if(!process.env.LOCALAPPDATA||!existsSync(alias))return;
 expect(getShellConfig(alias)).toEqual({shell:alias,args:['-c']});
 expect(()=>memberShell(getShellConfig(alias))).toThrow('WSL 启动器');
});

test('python and python3 in a member command auto-prepare the document toolchain on demand and report clearly when unavailable',async()=>{
 if(process.platform==='win32'&&!existsSync(getShellConfig().shell))return;
 const f=await tempFixture('native-member-python-');
 let autoProvision=false;
 const ensureSpy=spyOn(pythonToolchain,'ensureDocumentToolchain').mockImplementation(async(venvDir:string)=>{
  if(!autoProvision)return false;
  const python=venvPythonPath(venvDir);
  await mkdir(dirname(python),{recursive:true});
  if(!existsSync(python))await link(process.execPath,python).catch(()=>copyFile(process.execPath,python));
  return true;
 });
 try{
  const workspace=join(f.root,'workspace'),tempDir=join(f.root,'tmp'),artifactsDir=join(f.root,'artifacts'),venvDir=join(f.root,'venv');
  for(const path of [workspace,tempDir,artifactsDir])await mkdir(path,{recursive:true});
  const env=await createMemberEnv({workspaceDir:workspace,tempDir,artifactsDir,phone:'alice',scope:groupScope('g'),venvDir,materialsIndexPath:join(f.root,'index/materials.md')});
  const run=async(command:string,spill?:{afterBytes:number;afterLines:number})=>{let output='';const result=await env.exec(command,{timeout:60,spill,onOutput:text=>{output+=text;}},context);return{code:result.ok?result.value.exitCode:result.error.message,spillPath:result.ok?result.value.spillPath:undefined,output:output.trim()};};
  // Plain shell commands do not trigger Python provisioning, and long (>8 KB) scripts run intact without leaking SHELL_COMMAND_ENV_VAR.
  expect(await run('echo plain')).toMatchObject({code:0,output:'plain'});
  const longText='x'.repeat(10_000);
  const longResult=await run(`s='${longText}'\nprintf '%s:%s' "\${#s}" "\${${SHELL_COMMAND_ENV_VAR}:-unset}"`);
  expect(longResult).toMatchObject({code:0,output:'10000:unset'});
  expect(ensureSpy).toHaveBeenCalledTimes(0);
  // Unavailable toolchain: auto-prepare runs and the fallback message mentions uv/config, never document_environment.
  for(const name of ['python','python3']){
   const res=await run(name+' -c "print(1)"; echo "code=$?"');
   expect(res).toMatchObject({code:0,output:'Python 文档解析环境不可用，请联系管理员检查 uv 或文档环境配置\ncode=127'});
   expect(res.output).not.toContain('document_environment');
  }
  expect(ensureSpy).toHaveBeenCalledTimes(2);
  // Auto-provision succeeds on the fly when python/python3 is invoked, without calling document_environment first.
  autoProvision=true;
  const script='const input=await Bun.stdin.text();console.log(JSON.stringify([process.argv.slice(2),input.trim()]))';
  await writeFile(join(tempDir,'echo.ts'),script);
  const echo=shellPath(join(tempDir,'echo.ts'));
  expect(await run(`python "${echo}" a "b c" <<'EOF'\nfrom stdin\nEOF`)).toMatchObject({code:0,output:'[["a","b c"],"from stdin"]'});
  expect(await run(`echo piped | python3 "${echo}" x`)).toMatchObject({code:0,output:'[["x"],"piped"]'});
  expect(ensureSpy).toHaveBeenCalledTimes(4);
  // Non-spilling runs unlink their log file; spilling runs store it under artifactsDir/bash-logs and readTextFile can read it.
  expect(await readdir(join(artifactsDir,'bash-logs'))).toEqual([]);
  const spilled=await run('echo "0123456789abcdef"',{afterBytes:4,afterLines:100});
  expect(spilled.spillPath).toStartWith(join(artifactsDir,'bash-logs'));
  expect(await env.readTextFile(spilled.spillPath!,context)).toEqual({ok:true,value:expect.stringContaining('0123456789abcdef')});
 }finally{ensureSpy.mockRestore();await f.cleanup();}
},60_000);

test('per-call native environments keep cwd independent, allow reading artifactsDir while refusing writes to it, and bound binary reads',async()=>{
 const f=await tempFixture('native-member-env-');
 try{
  const workspace=join(f.root,'workspace'),alice=join(f.root,'alice'),aliceReq=join(alice,'tasks','msg-1'),aliceArt=join(f.root,'alice-artifacts'),bob=join(f.root,'bob');
  for(const path of [workspace,alice,aliceReq,aliceArt,bob])await mkdir(path,{recursive:true});
  await writeFile(join(workspace,'material.txt'),'reference');
  await writeFile(join(aliceArt,'result.txt'),'service-artifact');
  await writeFile(join(bob,'private.txt'),'bob');
  const a=await createMemberEnv({workspaceDir:workspace,tempDir:alice,requestDir:aliceReq,artifactsDir:aliceArt,phone:'alice',scope:groupScope('g'),venvDir:join(f.root,'venv'),materialsIndexPath:join(f.root,'index/materials.md')});
  const b=await createMemberEnv({workspaceDir:workspace,tempDir:bob,phone:'bob',scope:groupScope('g'),venvDir:join(f.root,'venv'),materialsIndexPath:join(f.root,'index/materials.md')});
  expect(a).not.toBe(b);expect(a.cwd).toBe(workspace);
  expect(await a.readTextFile(join(workspace,'material.txt'),context)).toEqual({ok:true,value:'reference'});
  expect(await a.readTextFile(join(aliceArt,'result.txt'),context)).toEqual({ok:true,value:'service-artifact'});
  expect((await b.readTextFile(join(aliceArt,'result.txt'),context)).ok).toBe(false);
  expect((await a.readTextFile(join(bob,'private.txt'),context)).ok).toBe(false);
  expect((await a.writeFile(join(workspace,'material.txt'),'changed',context)).ok).toBe(false);
  expect((await a.writeFile(join(aliceArt,'result.txt'),'tampered',context)).ok).toBe(false);
  expect((await a.writeFile(join(alice,'outside-req.txt'),'nope',context)).ok).toBe(false);
  expect((await a.writeFile(join(aliceReq,'sub/draft.txt'),'draft',context)).ok).toBe(true);
  const reader=await a.openBinaryReader(join(workspace,'material.txt'),undefined,context);expect(reader.ok).toBe(true);
  if(reader.ok){try{expect((await reader.value.read(0,64*1024*1024,context)).ok).toBe(false);expect((await reader.value.read(0,9,context))).toEqual({ok:true,value:Buffer.from('reference')});}finally{await reader.value.close(context);}}
 }finally{await f.cleanup();}
});
