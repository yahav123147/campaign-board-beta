import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureClient } from '../../scripts/configure-client.mjs';
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const repo = process.cwd();
const read = (file: string) => fs.readFileSync(file, 'utf8');
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const storageKeys = ['CAMPAIGN_COUNCIL_DATA_DIR','CAMPAIGN_COUNCIL_CLIENT_PROFILE','RUNS_DIR_OVERRIDE','RUNS_LEGACY_DIR_OVERRIDE','LANDING_PAGES_DIR','CAMPAIGN_COUNCIL_CHROME_PROFILE_DIR','CAMPAIGN_COUNCIL_MOCKUP_CACHE_DIR'];
let base: string, home: string, root: string, state: string, node: string, env: NodeJS.ProcessEnv;
let children: ChildProcess[] = [];
const write = (file: string, text: string, mode = 0o600) => { fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file,text,{mode}); };
function fake(name: string, text: string) {
  const file = path.join(base,name); write(file, '#!/bin/bash\n'+text+'\n',0o700);
  env['CAMPAIGN_BOARD_'+name.toUpperCase()] = file; return file;
}
function run(...args: string[]) { return spawnSync('/bin/bash',[path.join(root,'board.sh'),...args],{env,encoding:'utf8',timeout:45000}); }
function result(r: ReturnType<typeof run>, code: string, status=0) {
  expect(r.error).toBeUndefined(); expect(r.status,r.stdout+r.stderr).toBe(status); expect(r.stderr).toBe('');
  expect(r.stdout.match(/^@@board .+$/gm)).toHaveLength(1); expect(r.stdout).toContain('code='+code);
  const catalog = Object.values(JSON.parse(read(path.join(repo,'install/messages-he.json')))) as string[];
  for (const line of r.stdout.trim().split('\n').filter(x=>!x.startsWith('@@board '))) {
    expect(catalog.some(text=>new RegExp('^'+text.split(/\{\w+\}/).map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('[A-Za-z0-9_.:/+\\-]+')+'$').test(line)),line).toBe(true);
  }
}
function tree(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).sort().map(name=>{ const file=path.join(dir,name), s=fs.lstatSync(file);
    return name+':'+s.mode+':'+(s.isSymbolicLink()?fs.readlinkSync(file):s.isDirectory()?tree(file):createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  }).join('\n');
}
async function server(started?: string, ignoreTerm = false) {
  const child=spawn('/bin/bash',['-c',(ignoreTerm ? 'trap \'\' TERM; ' : '')+'while :; do /bin/sleep 1; done'],{stdio:'ignore'}); children.push(child);
  await new Promise(resolve=>setTimeout(resolve,100));
  if (env.CAMPAIGN_BOARD_PROC_ROOT) {
    write(path.join(env.CAMPAIGN_BOARD_PROC_ROOT, String(child.pid), 'stat'), `${child.pid} (server) S ${'0 '.repeat(18)}12345`);
  }
  const identity=spawnSync('/bin/bash',['-c','source "$1"; cb_proc_started "$2"','test',path.join(root,'install/lib/protocol.sh'),String(child.pid)],{env,encoding:'utf8'}).stdout.trim();
  write(path.join(state,'server.json'),JSON.stringify({pid:child.pid,started:started??identity,port:4313,boardRoot:root}));
  return child;
}
function fullInstall() {
  for (const name of ['INSTALL-WITH-CLAUDE.md','check-mac.sh',...['download','clt','env','login','doctor','launcher','launchers','marker','install-state','ops'].map(prefix=>`.${prefix}.aB0123`)]) write(path.join(state,name),'verified starter output');
  write(path.join(state,'install-state.json'),JSON.stringify({boardRoot:root,releaseCommit:'a'.repeat(40),completedSteps:[{step:'node',completedAt:'2026-11-27T10:00:00Z'}]}));
  write(path.join(state,'logs/private.log'),'private-content buyer@example.com');
  write(path.join(state,'phases/node.json'),JSON.stringify({status:'ok',last:'@@board step=node status=ok code=NODE_OK',attempt:'a'.repeat(32)}));
  write(path.join(home,'.campaign-council-venv/.campaign-board-lock.sha256'),'b'.repeat(64)+' 3.12.16\n');
  const cache=path.join(home,'Library/Caches/ms-playwright');
  write(path.join(cache,'chromium-1234/file'),'ours'); write(path.join(cache,'ffmpeg-1234/file'),'existing');
  write(path.join(state,'browser-cache.json'),JSON.stringify([{name:'chromium-1234',preexisting:false},{name:'ffmpeg-1234',preexisting:true}]));
  const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
  write(path.join(home,'Desktop',name),'#!/bin/bash\ncb_board_root=x\n'+read(path.join(root,'install/mac/launcher.template.sh')),0o700);
  write(path.join(home,name),'buyer replaced this',0o700);
  const label='il.campaign-board.node.'+'a'.repeat(32);
  write(path.join(state,'launchd',label+'.plist'),`<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string></dict></plist>`);
  write(path.join(base,'loaded'),'');
  fake('launchctl',`printf '%s\\n' "$*" >> ${quote(path.join(base,'launchctl.calls'))}\ncase "$1" in list) [ -f ${quote(path.join(base,'loaded'))} ] ;; bootout) /bin/rm -f ${quote(path.join(base,'loaded'))} ;; *) exit 99 ;; esac`);
  for (const item of ['.npm/keep','.claude/keep','.zshrc','Library/Caches/other/keep']) write(path.join(home,item),'keep');
}
describe.skipIf(process.platform !== 'darwin')('Mac stop, support and uninstall',()=>{
  beforeEach(()=>{
    base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mac-ops-')));
    home=path.join(base,'home \u05d1 space'); root=path.join(home,'board'); state=path.join(home,'.campaign-board');
    fs.cpSync(path.join(repo,'install'),path.join(root,'install'),{recursive:true}); fs.copyFileSync(path.join(repo,'board.sh'),path.join(root,'board.sh'));
    env={...process.env,NODE_ENV:'development',HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',CAMPAIGN_BOARD_TEST:'1',CAMPAIGN_BOARD_STATE_DIR:state,CAMPAIGN_BOARD_ACCOUNT_HOME:home};
    for (const key of storageKeys) delete env[key];
    // Lifecycle tests isolate the socket boundary; the real probe has its own
    // integration check below because the managed sandbox can deny bind().
    fs.appendFileSync(path.join(root,'install/lib/server.sh'),`\ncb_server_data() { if [ "$1" = port-free ]; then return "\${CAMPAIGN_BOARD_TEST_PORT_RESULT-0}"; fi; /usr/bin/perl "$cb_board_root/install/lib/ops.pl" "$@" 2>/dev/null; }\n`);
    env.CAMPAIGN_BOARD_PROC_ROOT=path.join(base,'proc');
    write(path.join(env.CAMPAIGN_BOARD_PROC_ROOT,'sys/kernel/random/boot_id'),'test-boot');
    fake('sysctl','case "$2" in hw.optional.arm64) echo 1 ;; hw.memsize) echo 17179869184 ;; *) echo arm64 ;; esac');
    fake('open',`printf '%s\\n' "$@" > ${quote(path.join(base,'open.args'))}`);
    const claude=fake('claude','echo "2.1.0 private buyer@example.com sk-secret"');
    write(path.join(state,'env'),`export CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(claude)}\n`);
    const version=JSON.parse(read(path.join(root,'install/tools.lock.json'))).node.version;
    node=path.join(state,`tools/node-v${version}-darwin-arm64/bin/node`);
    write(node,`#!/bin/bash\nexec ${quote(process.execPath)} "$@"\n`,0o700);
    fs.mkdirSync(path.join(root,'node_modules'),{recursive:true}); fs.symlinkSync(path.join(repo,'node_modules/@next'),path.join(root,'node_modules/@next'));
    write(path.join(root,'.env.local'),'PREVIEW_PORT=4322\n');
  });
  afterEach(async()=>{ for(const c of children) { c.kill('SIGKILL'); } children=[]; await new Promise(r=>setTimeout(r,50)); fs.rmSync(base,{recursive:true,force:true}); });
  async function paused(point: string, args = ['uninstall','--yes']) {
    const hook=path.join(base,'pause');
    const child=spawn('/bin/bash',[path.join(root,'board.sh'),...args],{env:{...env,CAMPAIGN_BOARD_OPS_PAUSE:hook,CAMPAIGN_BOARD_OPS_POINT:point}}); children.push(child);
    let stdout='',stderr=''; child.stdout!.on('data',b=>stdout+=b); child.stderr!.on('data',b=>stderr+=b);
    const done=new Promise<{status:number|null,stdout:string,stderr:string,error:undefined}>(resolve=>child.on('close',status=>resolve({status,stdout,stderr,error:undefined})));
    for(let n=0;n<500&&!fs.existsSync(hook+'.ready');n++) { if(child.exitCode!==null) throw new Error(stdout+stderr); await new Promise(r=>setTimeout(r,20)); }
    expect(fs.existsSync(hook+'.ready')).toBe(true);
    return {resume:()=>write(hook+'.resume',''),done};
  }
  it.each(['uninstall','help'])('refuses root before loading libraries for %s',command=>{
    const id=fake('id','echo 0');
    write(path.join(root,'board.sh'),read(path.join(root,'board.sh')).replace('/usr/bin/id -u',`${quote(id)} -u`));
    const marker=path.join(base,'sourced');
    write(path.join(root,'install/lib/protocol.sh'),`touch ${quote(marker)}\n`);
    result(run(command),'RUN_AS_ROOT',20);expect(fs.existsSync(marker)).toBe(false);
  });
  it.each(['state','venv'])('protects a case variant data path in %s without Node',kind=>{
    fullInstall();fs.unlinkSync(node);
    const target=kind==='state'?path.join(state,'tools'):path.join(home,'.campaign-council-venv');
    const file=path.join(target,'Business/keep');write(file,'business');
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(path.dirname(file).toUpperCase())}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it('protects NFD and NFC spellings without Node',()=>{
    fs.unlinkSync(node);const file=path.join(state,'cache/caf\u00e9/keep');write(file,'business');
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(path.dirname(file).normalize('NFD'))}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['missing','broken','present'].flatMap(nodeState=>['nbsp','space','leading','dollar','escape','relative','control'].map(value=>({nodeState,value}))))('refuses ambiguous $value with Node $nodeState',({nodeState,value})=>{
    if(nodeState==='missing')fs.unlinkSync(node);else if(nodeState==='broken')write(node,'#!/bin/bash\nexit 1\n',0o700);
    const values:Record<string,string>={nbsp:state+'\u00a0',space:JSON.stringify(state+' '),leading:JSON.stringify('\u00a0'+state),dollar:'$HOME/data',escape:'"'+state+'\\n"',relative:'data',control:'"'+state+'\u0001"'};
    write(path.join(state,'logs/keep'),'business');write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${values[value]}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(read(path.join(state,'logs/keep'))).toBe('business');
  });
  it.each(storageKeys)('protects %s set only in .env without Node',key=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/business/keep');write(file,'business');
    write(path.join(root,'.env'),`${key}=${JSON.stringify(key.endsWith('PROFILE')?file:path.dirname(file))}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['.env.development.local','.env.local','.env.development','.env'])('reads protected paths in %s without Node',file=>{
    fs.unlinkSync(node);write(path.join(state,'cache/keep'),'business');
    write(path.join(root,file),`RUNS_DIR_OVERRIDE=${JSON.stringify(path.join(state,'cache'))}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(state,'cache/keep'))).toBe('business');
  });
  it('validates shadowed values and protects the development override',()=>{
    fs.unlinkSync(node);write(path.join(state,'logs/keep'),'business');
    write(path.join(root,'.env.development.local'),`LANDING_PAGES_DIR=${JSON.stringify(path.join(state,'logs'))}\n`);
    write(path.join(root,'.env'),`LANDING_PAGES_DIR=$HOME/other\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);
    write(path.join(root,'.env'),`LANDING_PAGES_DIR=${JSON.stringify(path.join(home,'other'))}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(state,'logs/keep'))).toBe('business');
  });
  it.each(['venv','browser'])('keeps a %s containing the checkout without Node',kind=>{
    fullInstall();fs.unlinkSync(node);
    const target=kind==='venv'?path.join(home,'.campaign-council-venv'):path.join(home,'Library/Caches/ms-playwright/chromium-1234');
    const nextRoot=path.join(target,'board');fs.renameSync(root,nextRoot);root=nextRoot;
    const before=tree(target);result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(tree(target)).toBe(before);
  });
  it('ignores harmless whole-line commented storage keys without Node',()=>{
    fs.unlinkSync(node);write(path.join(root,'.env.local'),'  # CAMPAIGN_COUNCIL_DATA_DIR=old\n\t# RUNS_DIR_OVERRIDE=relative\n');
    result(run('uninstall','--yes'),'UNINSTALL_OK');
  });
  it.each(['opus-comment','codex-comment','nel-key','unicode-key','line-separator','paragraph-separator'])('preserves no-Node parser divergence sentinel: %s',kind=>{
    fullInstall();fs.unlinkSync(node);
    const target=kind==='nel-key'||kind==='unicode-key'?path.join(home,'.campaign-council-venv/data'):path.join(state,kind==='opus-comment'?'inbox':'logs');
    const file=path.join(target,'keep');write(file,'business');
    const setting=`RUNS_DIR_OVERRIDE=${target}`;
    const inputs:Record<string,string>={
      'opus-comment':`OTHER="x\n# "\n${setting}\n"\n`,
      'codex-comment':`A="\n# "\n${setting}\nB="\n"\n`,
      'nel-key':`OTHER\u0085="x\n${setting}\n"\n`,
      'unicode-key':`OTHER\u00e9="x\n${setting}\n"\n`,
      'line-separator':`A="x"\u2028${setting}\n`,
      'paragraph-separator':`A="x"\u2029${setting}\n`,
    };
    // The pinned Next parser sees the setting in every reported divergence.
    const parsed=spawnSync(process.execPath,['-e',`const {processEnv}=require('@next/env'); const [,parsed]=processEnv([{path:'.env',contents:process.argv[1],env:{}}],undefined,console,true); process.stdout.write(JSON.stringify(parsed));`,inputs[kind]],{cwd:repo,env,encoding:'utf8',timeout:25000});
    expect(parsed.error).toBeUndefined();expect(parsed.status,parsed.stderr).toBe(0);
    expect(JSON.parse(parsed.stdout).RUNS_DIR_OVERRIDE).toBe(target);
    write(path.join(root,'.env.local'),inputs[kind]);
    const refused=['nel-key','unicode-key','line-separator','paragraph-separator'].includes(kind);
    result(run('uninstall','--yes'),refused?'UNINSTALL_UNSAFE':'UNINSTALL_PARTIAL',refused?20:10);
    expect(read(file)).toBe('business');
  });
  it.each(['.env.development.local','.env.local','.env.development','.env'])('protects comment-only path tokens in %s without Node',name=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/keep');write(file,'business');
    const alias=path.join(base,'runs-alias');fs.symlinkSync(path.dirname(file),alias);
    write(path.join(root,name),`# archived runs: "${alias}/"\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['invalid-utf8','control','c1-control','nbsp','nel','ogham','en-space','narrow-space','ideographic-space','bom','dollar','backslash','tilde'])('refuses unsafe file content outside storage assignments: %s',kind=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/keep');write(file,'business');
    const chars:Record<string,string>={'control':'\u0001','c1-control':'\u009f','nbsp':'\u00a0','nel':'\u0085','ogham':'\u1680','en-space':'\u2002','narrow-space':'\u202f','ideographic-space':'\u3000','bom':'\ufeff','dollar':'$HOME','backslash':'\\','tilde':'~/data'};
    fs.writeFileSync(path.join(root,'.env.local'),kind==='invalid-utf8'?Buffer.from([0x23,0xff]):`${['dollar','backslash','tilde'].includes(kind)?'OTHER=':'# '}${chars[kind]}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(read(file)).toBe('business');
  });
  it.each(['$HOME','\\','~/data'].flatMap(value=>['"',"'",'`'].map(delimiter=>({value,delimiter}))))('refuses $value on a comment-looking line inside $delimiter quotes',({value,delimiter})=>{
    fs.unlinkSync(node);write(path.join(state,'logs/keep'),'business');
    write(path.join(root,'.env.local'),`OTHER=${delimiter}first\n# ${value}\nlast${delimiter}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(read(path.join(state,'logs/keep'))).toBe('business');
  });
  it.each(['$HOME','\\','~/data'])('allows %s only on unmatched whole-line comments and protects their paths',value=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/keep');write(file,'business');
    const alias=path.join(base,'runs-alias');fs.symlinkSync(path.dirname(file),alias);
    write(path.join(root,'.env.local'),` \t# ${value} "${alias}/"\nOTHER=literal\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['$HOME','\\','~/data'])('still refuses %s in an inline comment',value=>{
    fs.unlinkSync(node);write(path.join(root,'.env.local'),`OTHER=literal # ${value}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);
  });
  it.each(['$HOME','\\','~/data'])('refuses %s on a whole-line comment consumed by the previous assignment match',value=>{
    fs.unlinkSync(node);write(path.join(root,'.env.local'),`OTHER=literal\n \t# ${value}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);
  });
  it('refuses NODE_ENV=test without removing installation or test data',()=>{
    fullInstall();fs.unlinkSync(node);env={...env,NODE_ENV:'test'};
    write(path.join(root,'.env.test.local'),`RUNS_DIR_OVERRIDE=${state}/logs\n`);
    for(const name of ['maintenance.lock','server.lock'])write(path.join(state,name),'');
    const before=tree(home);result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(tree(home)).toBe(before);
  });
  it.each(['old','current'].flatMap(wording=>[false,true].map(unknown=>({wording,unknown}))))('uninstalls real configure-client output without Node ($wording, unknown $unknown)',async({wording,unknown})=>{
    fullInstall();
    for(const item of ['.env.example','config','templates','vendor/landing-skill','assets/fonts/Heebo.ttf']) {
      fs.cpSync(path.join(repo,item),path.join(root,item),{recursive:true});
    }
    if(wording==='old') {
      const example=read(path.join(root,'.env.example')).split('\n');
      example[4]='# Dotenv does not expand ~ or $HOME, so write the complete absolute path.';
      write(path.join(root,'.env.example'),example.join('\n'));
    }
    fs.unlinkSync(path.join(root,'.env.local'));
    const client=await configureClient({name:'Private Business',id:'private-business',fact:'Provides consulting.',previewPort:'4399'},
      {projectRoot:root,platform:'darwin',home,run:async()=>{}});
    expect(read(client.envPath)).toContain(JSON.stringify(client.dataDirectory));
    write(path.join(client.dataDirectory,'keep'),'business');
    fs.unlinkSync(node);
    if(unknown)write(path.join(state,'buyer/keep'),'unknown business');
    result(run('uninstall','--yes'),unknown?'UNINSTALL_PARTIAL':'UNINSTALL_OK',unknown?10:0);
    expect(read(path.join(client.dataDirectory,'keep'))).toBe('business');
    expect(fs.existsSync(state)).toBe(unknown);
    if(unknown)expect(read(path.join(state,'buyer/keep'))).toBe('unknown business');
  });
  it.each(['.inspection.aB0123', '.update-pin.aB012345'])('removes owned temporary directory %s without following child links', name=>{
    fullInstall();fs.unlinkSync(node);const work=path.join(state,name),outside=path.join(home,'buyer/keep');
    write(outside,'business');write(path.join(work,'inspection.pem'),'temporary certificates');
    fs.symlinkSync(path.dirname(outside),path.join(work,'link'));
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);expect(read(outside)).toBe('business');
  });
  it.each(['file','symlink','short-name','long-name','owner','device'])('keeps unsafe or unknown inspection leftovers: %s',kind=>{
    fs.unlinkSync(node);
    const work=path.join(state,kind==='short-name'?'.inspection.aB012':kind==='long-name'?'.inspection.aB01234':'.inspection.aB0123');
    const outside=path.join(home,'buyer/keep');write(outside,'business');
    if(kind==='file')write(work,'business');
    else if(kind==='symlink')fs.symlinkSync(path.dirname(outside),work);
    else write(path.join(work,'keep'),'business');
    if(kind==='owner'||kind==='device') {
      env.CAMPAIGN_BOARD_OPS_DENY=path.join(work,'keep');env.CAMPAIGN_BOARD_OPS_DENY_KIND=kind;
    }
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    expect(read(kind==='file'?work:path.join(work,'keep'))).toBe('business');expect(read(outside)).toBe('business');
  });
  it.each(storageKeys)('protects inherited %s without Node',key=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/keep');write(file,'business');
    env[key]=key==='CAMPAIGN_COUNCIL_CLIENT_PROFILE'?file:path.dirname(file);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['$HOME/data','~/data','/data\\cache','/data\u0085','/data\u2028','/data\u2029','/data\ufeff','/data\u0001','relative'])('refuses unsafe inherited storage value %j',value=>{
    fs.unlinkSync(node);const file=path.join(state,'logs/keep');write(file,'business');env.RUNS_DIR_OVERRIDE=value;
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(read(file)).toBe('business');
  });
  it('finishes a full install removal including verified starter outputs',()=>{
    fullInstall();result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it.each(['directory','symlink','hardlink','wrong-name'])('keeps unsafe or unknown download leftovers: %s',kind=>{
    fs.unlinkSync(node);const file=path.join(state,kind==='wrong-name'?'.download.aB01234':'.download.aB0123');
    const outside=path.join(home,'buyer');write(outside,'business');
    if(kind==='directory')write(path.join(file,'keep'),'business');
    else if(kind==='symlink')fs.symlinkSync(outside,file);
    else if(kind==='hardlink')fs.linkSync(outside,file);
    else write(file,'business');
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    expect(read(kind==='directory'?path.join(file,'keep'):file)).toBe('business');expect(read(outside)).toBe('business');
  });
  it('preserves unknown state entries and retries from the checkout',()=>{
    fullInstall();write(path.join(state,'buyer/keep'),'business');write(path.join(state,'.unknown'),'private');
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    expect(read(path.join(state,'buyer/keep'))).toBe('business');expect(read(path.join(state,'.unknown'))).toBe('private');
    expect(fs.existsSync(path.join(state,'tools'))).toBe(false);expect(fs.existsSync(path.join(state,'logs'))).toBe(false);
    const before=tree(home);result(run('uninstall'),'UNINSTALL_CONFIRM',10);expect(tree(home)).toBe(before);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(state,'buyer/keep'))).toBe('business');
  });
  it('removes only the installer fixed state entries',()=>{
    fs.unlinkSync(node);
    for(const name of ['cache','logs','phases','launchd','support','ca','inbox'])write(path.join(state,name,'fixture'),'ours');
    for(const name of ['answers.json','checkout-verified','clt-requested','login.command','launcher.path','env.lock','install-state.lock','starting.lock','update-start.lock','update.pending-pin'])write(path.join(state,name),'ours');
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it('protects aliases by directory identity and missing descendant ancestors',()=>{
    fs.unlinkSync(node);const cache=path.join(state,'cache');write(path.join(cache,'keep'),'business');
    fs.symlinkSync(cache,path.join(home,'business-alias'));
    write(path.join(root,'.env.local'),`RUNS_DIR_OVERRIDE=${JSON.stringify(path.join(home,'business-alias/not-created/runs'))}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(cache,'keep'))).toBe('business');
  });
  it.each(['data','profile','legacy'])('always preserves business content inside board: %s',kind=>{
    fullInstall();fs.unlinkSync(node);
    const file=path.join(root,kind==='data'?'data/keep':kind==='profile'?'client/profile.json':'runs/x/run.json');write(file,'business');
    write(path.join(root,'.env.local'),kind==='legacy'?'':`${kind==='data'?'CAMPAIGN_COUNCIL_DATA_DIR':'CAMPAIGN_COUNCIL_CLIENT_PROFILE'}=${JSON.stringify(kind==='data'?path.dirname(file):file)}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(file)).toBe('business');expect(fs.existsSync(root)).toBe(true);
  });
  it.each(['KEY=value','KEY = value','KEY: value','export KEY=value',"KEY='value'",'KEY="value"','KEY=`value`'].flatMap(form=>['CAMPAIGN_COUNCIL_DATA_DIR','CAMPAIGN_COUNCIL_CLIENT_PROFILE'].map(key=>({form,key}))))('protects no-Node assignment $key $form',({form,key})=>{
    fs.unlinkSync(node);const file=path.join(state,'data/keep');write(file,'business');
    const value=key.endsWith('PROFILE')?file:path.dirname(file);
    write(path.join(root,'.env.local'),form.replace('KEY',key).replace('value',value)+'\n');
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe('business');
  });
  it.each(['KEY:value','KEY value','KEY="/unclosed','KEY=$MISSING/data'])('refuses ambiguous no-Node settings %s',form=>{
    fs.unlinkSync(node);write(path.join(root,'.env.local'),form.replace('KEY','CAMPAIGN_COUNCIL_DATA_DIR')+'\n');
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);expect(fs.existsSync(state)).toBe(true);
  });
  it.each(['venv','browser','launcher'])('protects data overlapping automatic target %s',kind=>{
    fullInstall();const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
    const target=kind==='venv'?path.join(home,'.campaign-council-venv'):kind==='browser'?path.join(home,'Library/Caches/ms-playwright/chromium-1234'):path.join(home,'Desktop');
    const file=path.join(target,kind==='launcher'?name:'business');if(kind!=='launcher')write(file,'business');const before=read(file);
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(target)}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(file)).toBe(before);
  });
  it.each(['owner','unlink','device'])('continues siblings after a refused venv child: %s',kind=>{
    fullInstall();const venv=path.join(home,'.campaign-council-venv'),blocked=path.join(venv,'blocked');
    write(path.join(blocked,'keep'),'blocked');write(path.join(venv,'z-sibling'),'remove');
    env.CAMPAIGN_BOARD_OPS_DENY=blocked;env.CAMPAIGN_BOARD_OPS_DENY_KIND=kind;
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    expect(read(path.join(blocked,'keep'))).toBe('blocked');expect(fs.existsSync(path.join(venv,'z-sibling'))).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
    delete env.CAMPAIGN_BOARD_OPS_DENY;delete env.CAMPAIGN_BOARD_OPS_DENY_KIND;
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it('keeps an empty state directory for retry after a partial install removal',()=>{
    const venv=path.join(home,'.campaign-council-venv');
    write(path.join(venv,'.campaign-board-lock.sha256'),'b'.repeat(64)+' 3.12.16\n');
    const blocked=path.join(venv,'blocked');write(blocked,'keep');
    env.CAMPAIGN_BOARD_OPS_DENY=blocked;env.CAMPAIGN_BOARD_OPS_DENY_KIND='unlink';
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(fs.existsSync(state)).toBe(true);
    delete env.CAMPAIGN_BOARD_OPS_DENY;delete env.CAMPAIGN_BOARD_OPS_DENY_KIND;
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(venv)).toBe(false);
  });
  it.each(['job','state'])('keeps verification files after partial removal for a retry: %s',kind=>{
    fullInstall();
    write(path.join(state,'checkout-verified'),'verified checkout');
    const retained=['install-state.json','INSTALL-WITH-CLAUDE.md','checkout-verified'];
    const before=retained.map(name=>read(path.join(state,name)));
    if(kind==='job') {
      fake('launchctl','case "$1" in list) exit 0 ;; bootout) exit 1 ;; *) exit 99 ;; esac');
    } else {
      write(path.join(state,'server.lock'),'');
      env.CAMPAIGN_BOARD_OPS_DENY=path.join(state,'server.lock');
      env.CAMPAIGN_BOARD_OPS_DENY_KIND='rmdir';
    }
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    for(const [index,name] of retained.entries()) expect(read(path.join(state,name))).toBe(before[index]);
    fake('launchctl','exit 1');
    delete env.CAMPAIGN_BOARD_OPS_DENY;delete env.CAMPAIGN_BOARD_OPS_DENY_KIND;
    result(run('uninstall','--yes'),'UNINSTALL_OK');
    for(const name of retained) expect(fs.existsSync(path.join(state,name))).toBe(false);
    expect(fs.existsSync(state)).toBe(false);
  });
  it.each(['descendant','rmdir'])('retries final state failure from the checkout: %s',kind=>{
    fullInstall();const blocked=kind==='descendant'?path.join(state,'logs/blocked'):state;
    if(kind==='descendant')write(blocked,'keep');env.CAMPAIGN_BOARD_OPS_DENY=blocked;env.CAMPAIGN_BOARD_OPS_DENY_KIND=kind==='descendant'?'unlink':'rmdir';
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(fs.existsSync(root)).toBe(true);
    delete env.CAMPAIGN_BOARD_OPS_DENY;delete env.CAMPAIGN_BOARD_OPS_DENY_KIND;
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it('does not change a target parent permission',()=>{
    fullInstall();const parent=path.join(home,'Library/Caches/ms-playwright');fs.chmodSync(parent,0o500);
    try {result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(fs.statSync(parent).mode&0o777).toBe(0o500);expect(read(path.join(parent,'chromium-1234/file'))).toBe('ours');}
    finally {fs.chmodSync(parent,0o700);}
  });
  it.each(['launcher','doctor','first-start','claude-find','claude-login','claude-status','wait','status'])('gates state-writing command %s during removal',async command=>{
    const p=await paused('state-lock-unlinked');result(run(command,...(['wait','status'].includes(command)?['node']:[])),'UNINSTALL_IN_PROGRESS',10);p.resume();
    result(await p.done as ReturnType<typeof run>,'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it('treats a closed TIME_WAIT connection as a free port',async context=>{
    const net=await import('node:net');const listener=net.createServer(socket=>socket.end());
    const opened=await new Promise<boolean>((resolve,reject)=>{listener.once('error',(e:NodeJS.ErrnoException)=>e.code==='EPERM'?resolve(false):reject(e));listener.listen(0,'127.0.0.1',()=>resolve(true));});
    if(!opened){context.skip('Sandbox denies loopback sockets');return;}
    const port=(listener.address() as import('node:net').AddressInfo).port;
    await new Promise<void>((resolve,reject)=>{const socket=net.createConnection(port,'127.0.0.1');socket.on('error',reject);socket.on('close',()=>resolve());});
    await new Promise<void>(resolve=>listener.close(()=>resolve()));
    expect(spawnSync('/usr/bin/perl',[path.join(root,'install/lib/ops.pl'),'port-free',String(port)]).status).toBe(0);
  });
  it.each(['KEY=value','KEY = value','KEY: value','export KEY=value',"KEY='value'",'KEY="value"','KEY=`value`'])('accepts safe literal settings without Node: %s',form=>{
    fs.unlinkSync(node);const client=path.join(home,'Library/Application Support/Campaign Council Clients/client');write(path.join(client,'profile.json'),'business');
    write(path.join(root,'.env.local'),['CAMPAIGN_COUNCIL_DATA_DIR','CAMPAIGN_COUNCIL_CLIENT_PROFILE'].map(key=>form.replace('KEY',key).replace('value',key.endsWith('PROFILE')?path.join(client,'profile.json'):client)).join('\n')+'\n');
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(path.join(client,'profile.json'))).toBe('business');
  });
  it('protects a colon assignment when Node is broken',()=>{
    write(node,'#!/bin/bash\nexit 1\n',0o700);write(path.join(state,'data/keep'),'business');write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR: ${state}/data\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(state,'data/keep'))).toBe('business');
  });
  it.each(['Documents','board','Library/Application Support/Campaign Council Clients/client'])('rejects production state override %s in both entry points',folder=>{
    const target=path.join(home,folder);write(path.join(target,'keep'),'private');
    delete env.CAMPAIGN_BOARD_TEST;env.CAMPAIGN_BOARD_STATE_DIR=target;
    const before=tree(home);result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20);
    const direct=spawnSync('/usr/bin/perl',[path.join(root,'install/lib/ops.pl'),'uninstall',target,home,root,'yes','/bin/launchctl'],{env});
    expect(direct.status).toBe(4);expect(tree(home)).toBe(before);
  });
  it.each(['board','data'])('refuses state overlapping %s even in test mode',kind=>{
    const target=kind==='board'?root:path.join(home,'client');write(path.join(target,'keep'),'private');
    if(kind==='data') write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(target)}\n`);
    env.CAMPAIGN_BOARD_STATE_DIR=target;
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(read(path.join(target,'keep'))).toBe('private');
  });
  it.each(['inside','contains','alias','alias-parent'])('refuses state/data overlap through %s with missing Node',kind=>{
    fs.unlinkSync(node);
    const data=kind==='inside'?path.join(state,'data'):kind==='contains'?home:kind==='alias'?path.join(home,'alias'):path.join(home,'alias')+'/../data';
    if(kind==='alias')fs.symlinkSync(state,data);else if(kind==='alias-parent'){fs.mkdirSync(path.join(state,'sub'));fs.mkdirSync(path.join(state,'data'));fs.symlinkSync(path.join(state,'sub'),path.join(home,'alias'));}else fs.mkdirSync(data,{recursive:true});
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(data)}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    // Lock acquisition can add files, but all application content is preserved.
    expect(fs.existsSync(state)).toBe(true);expect(read(path.join(root,'.env.local'))).toContain(data);
  });
  it('recognizes a commented exported data assignment without Node',()=>{
    fs.unlinkSync(node);write(path.join(root,'.env.local'),`export CAMPAIGN_COUNCIL_DATA_DIR='${state}' # saved setting\n`);
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);expect(fs.existsSync(state)).toBe(true);
  });
  it('removes owned read-only directories without following descendant links',()=>{
    fullInstall();const venv=path.join(home,'.campaign-council-venv'),outside=path.join(base,'outside');
    write(path.join(outside,'keep'),'outside');fs.symlinkSync(outside,path.join(venv,'linked'));
    write(path.join(venv,'readonly/file'),'ours',0o444);fs.chmodSync(path.join(venv,'readonly'),0o500);fs.chmodSync(venv,0o500);
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(venv)).toBe(false);expect(read(path.join(outside,'keep'))).toBe('outside');
  });
  it.each(['','sub/folder'])('preserves a real Git checkout with read-only objects from cwd %s',sub=>{
    fullInstall();
    for(const args of [['init'],['add','board.sh'],['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture']])
      expect(spawnSync('/usr/bin/git',args,{cwd:root}).status).toBe(0);
    const cwd=path.join(root,sub);fs.mkdirSync(cwd,{recursive:true});
    result(spawnSync('/bin/bash',[path.join(root,'board.sh'),'uninstall','--yes'],{env,cwd,encoding:'utf8'}),'UNINSTALL_OK');
    expect(fs.existsSync(root)).toBe(true);expect(fs.existsSync(state)).toBe(false);
  });
  it('does not follow an ancestor swapped after validation',async()=>{
    fullInstall();const parent=path.join(home,'Library/Caches'), old=parent+'-old', outside=path.join(base,'outside');
    write(path.join(outside,'ms-playwright/chromium-1234/keep'),'outside');
    const p=await paused('validated');fs.renameSync(parent,old);fs.symlinkSync(outside,parent);p.resume();
    result(await p.done as ReturnType<typeof run>,'UNINSTALL_PARTIAL',10);expect(read(path.join(outside,'ms-playwright/chromium-1234/keep'))).toBe('outside');
    expect(fs.existsSync(state)).toBe(true);
  });
  it.each(['validated','before-state','state-lock-unlinked'])('rejects a new step at the %s removal boundary',async point=>{
    const p=await paused(point);result(run('start','platform'),'UNINSTALL_IN_PROGRESS',10);p.resume();
    result(await p.done as ReturnType<typeof run>,'UNINSTALL_OK');expect(fs.existsSync(state)).toBe(false);
  });
  it.each(['launcher','venv'])('binds validated %s evidence to the removed inode',async item=>{
    fullInstall();const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
    const target=item==='launcher'?path.join(home,'Desktop',name):path.join(home,'.campaign-council-venv');
    const p=await paused('validated');fs.renameSync(target,target+'.old');
    if(item==='launcher')write(target,'buyer replacement');else write(path.join(target,'keep'),'buyer replacement');
    p.resume();result(await p.done as ReturnType<typeof run>,'UNINSTALL_PARTIAL',10);
    expect(read(item==='launcher'?target:path.join(target,'keep'))).toBe('buyer replacement');expect(fs.existsSync(state)).toBe(true);
  });
  it.each(['stop','uninstall'])('returns a busy code for a held server lock: %s',async command=>{
    const file=path.join(state,'server.lock');write(file,'');
    const child=spawn('/usr/bin/perl',['-MFcntl=:flock','-e','open my $f,"<",$ARGV[0] or die; flock($f,LOCK_EX) or die; $|=1; print "ready\\n"; sleep 20',file]);children.push(child);
    await new Promise<void>(resolve=>child.stdout!.once('data',()=>resolve()));
    result(run(command,...(command==='uninstall'?['--yes']:[])),command==='stop'?'STOP_BUSY':'UNINSTALL_BUSY',10);
  });
  it('retains launchd records when a job needs a retry',()=>{
    fullInstall();fake('launchctl','exit 0');
    result(run('uninstall','--yes'),'UNINSTALL_PARTIAL',10);
    expect(fs.readdirSync(path.join(state,'launchd'))).toHaveLength(1);
    fake('launchctl','exit 1');result(run('uninstall','--yes'),'UNINSTALL_OK');
  });
  it('suppresses both launchctl streams',()=>{
    fullInstall();const stub=env.CAMPAIGN_BOARD_LAUNCHCTL!;
    fs.writeFileSync(stub,read(stub).replace('#!/bin/bash\n','#!/bin/bash\necho planted-private-stdout; echo planted-private-stderr >&2\n'));
    const r=run('uninstall','--yes');result(r,'UNINSTALL_OK');expect(r.stdout+r.stderr).not.toContain('planted-private');
  });
  it('uses the same eligibility predicates for dry run and removal',()=>{
    fullInstall();fs.rmSync(path.join(base,'loaded'));fs.rmSync(path.join(home,'.campaign-council-venv/.campaign-board-lock.sha256'));
    const catalog=JSON.parse(read(path.join(root,'install/messages-he.json')));
    write(path.join(home,'Desktop',catalog['launcher.name']),'replaced');
    write(path.join(state,'browser-cache.json'),JSON.stringify([{name:'ffmpeg-1234',preexisting:true}]));
    const before=tree(home),r=run('uninstall');result(r,'UNINSTALL_CONFIRM',10);expect(tree(home)).toBe(before);
    for(const key of ['jobs','launchers','venv','browsers']) expect(r.stdout).not.toContain(catalog['uninstall.remove_'+key]);
  });
  it('removes a recorded older launcher but keeps a replacement',()=>{
    const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
    for(const [folder,body] of [['Desktop','older fixed template'],['','replacement']]) write(path.join(home,folder,name),body,0o700);
    write(path.join(state,'launchers.sha256'),createHash('sha256').update('older fixed template').digest('hex')+'  desktop\n'+createHash('sha256').update('old home template').digest('hex')+'  home\n');
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(path.join(home,'Desktop',name))).toBe(false);expect(read(path.join(home,name))).toBe('replacement');
  });
  it('keeps an edited launcher when its recorded hash differs even if the body is current',()=>{
    fullInstall();const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
    const file=path.join(home,'Desktop',name),body=read(file);
    write(path.join(state,'launchers.sha256'),createHash('sha256').update(body).digest('hex')+'  desktop\n');
    write(file,body.replace('cb_board_root=x','cb_board_root=buyer-edit'));
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(file)).toContain('buyer-edit');
  });
  it.each(['en_US.UTF-8','C'])('reads printf percent-q Claude paths and real version formats (%s)',locale=>{
    const cli=path.join(home,'bin/claude');write(cli,'#!/bin/bash\necho "2.1.0 (Claude Code)"\n',0o700);
    const assignment=spawnSync('/bin/bash',['-c','printf "export CAMPAIGN_COUNCIL_CLAUDE_BIN=%q\\n" "$1"','test',cli],{env:{...env,LC_ALL:locale}}).stdout;
    fs.writeFileSync(path.join(state,'env'),assignment);
    const version=JSON.parse(read(path.join(root,'install/tools.lock.json'))).uv.version;
    write(path.join(state,`tools/uv-${version}/uv`),'#!/bin/bash\necho "uv 0.13.10 (abc123 2026-11-01)"\n',0o700);
    result(run('support-bundle'),'SUPPORT_OK');const text=read(path.join(state,'support',fs.readdirSync(path.join(state,'support'))[0]));
    expect(text).toContain('version.claude=2.1.0');expect(text).toContain('version.uv=0.13.10');
  });
  it.each([false,true])('writes a reduced support report when Node is unavailable (broken %s)',broken=>{
    fullInstall();if(broken)write(node,'#!/bin/bash\nexit 1\n',0o700);else fs.unlinkSync(node);
    result(run('support-bundle'),'SUPPORT_OK');const folder=path.join(state,'support'),file=path.join(folder,fs.readdirSync(folder)[0]),text=read(file);
    expect(text).toContain('phase.node.code=NODE_OK');expect(text).not.toMatch(/private|buyer@/);
    for(const line of text.trim().split('\n'))expect(line).toMatch(/^(format|macos|chip|ram_gb|disk_free_gb|phase\.[a-z0-9-]+\.(status|code))=[A-Za-z0-9_.-]+$/);
    expect(fs.statSync(file).mode&0o777).toBe(0o600);
  });
  it('preserves a replaced server record during stale cleanup',()=>{
    const file=path.join(state,'server.json');
    const record=JSON.stringify({pid:99999999,started:'gone',port:4310,boardRoot:root}); write(file,record);
    const helper=path.join(root,'install/lib/ops.pl');
    const digest=spawnSync('/usr/bin/perl',[helper,'server-read',file],{encoding:'utf8'}).stdout.split('\n')[0];
    write(file+'.new',record); fs.renameSync(file+'.new',file);
    expect(spawnSync('/usr/bin/perl',[helper,'server-remove',file,digest]).status).toBe(0);
    expect(read(file)).toBe(record);
  });
  it.each([['stop','--wrong'],['support-bundle','--wrong'],['uninstall','--wrong']])('maps invalid arguments to one protocol failure: %s %s',(...args)=>{
    result(run(...args),'PROTOCOL_ERROR',20);
  });
  it('preserves unrecorded browser folders',()=>{
    const cache=path.join(home,'Library/Caches/ms-playwright/chromium-1234/file');write(cache,'existing');
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(cache)).toBe('existing');
  });
  it('keeps the client when a parent is symlinked',()=>{
    const outside=path.join(home,'other-client');write(path.join(outside,'profile.json'),'{}');
    const clients=path.join(home,'Library/Application Support/Campaign Council Clients');fs.mkdirSync(path.dirname(clients),{recursive:true});fs.symlinkSync(home,clients);
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_CLIENT_PROFILE=${JSON.stringify(clients+'/other-client/profile.json')}\n`);
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(path.join(outside,'profile.json'))).toBe('{}');
  });
  it('does not source environment contents while scanning runs',async()=>{
    await server();write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR="$(touch ${path.join(base,'executed')})"\n`);
    result(run('stop'),'PROTOCOL_ERROR',20);expect(fs.existsSync(path.join(base,'executed'))).toBe(false);
  });
  it('skips missing and stale records',()=>{
    result(run('stop'),'STOP_NOT_RUNNING');
    write(path.join(state,'server.json'),JSON.stringify({pid:99999999,started:'gone',port:4310,boardRoot:root}));
    result(run('stop'),'STOP_NOT_RUNNING'); expect(fs.existsSync(path.join(state,'server.json'))).toBe(false);
  });
  it.each([true, false])('bounds unreadable server identity with a deadline and pass backstop: clock advances=%s', advances => {
    const probe = spawnSync('/bin/bash', ['-c', `
      source "$1"
      # Unsetting SECONDS makes it an ordinary variable for a deterministic clock.
      unset SECONDS; SECONDS=0; calls=0
      cb_server_pid=123; cb_server_started=fixture
      cb_alive() { calls=$((calls + 1)); ${advances ? 'SECONDS=$((SECONDS + 1));' : ''} return 0; }
      cb_proc_started() { return 1; }
      cb_server_live; rc=$?
      printf '%s %s\\n' "$rc" "$calls"
    `, 'test', path.join(root, 'install/lib/server.sh')], {env, encoding:'utf8', timeout:15000});
    expect(probe.error).toBeUndefined(); expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout).toBe(advances ? '2 4\n' : '2 22\n');
  });
  it('reports not live when the process exits during the last identity probe', () => {
    const probe = spawnSync('/bin/bash', ['-c', `
      source "$1"
      unset SECONDS; SECONDS=0; calls=0
      cb_server_pid=123; cb_server_started=fixture
      # Alive until the final check at the limit, then gone.
      cb_alive() { calls=$((calls + 1)); SECONDS=$((SECONDS + 1)); [ "$calls" -lt 4 ]; }
      cb_proc_started() { return 1; }
      cb_server_live; rc=$?
      printf '%s %s\\n' "$rc" "$calls"
    `, 'test', path.join(root, 'install/lib/server.sh')], {env, encoding:'utf8', timeout:15000});
    expect(probe.error).toBeUndefined(); expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout).toBe('1 4\n');
  });
  // A macOS process that is exiting still answers kill(0) but its start time
  // can be unreadable for a moment; stop must wait it out, not report
  // PROTOCOL_ERROR (Job M part 2, beta runs 46601094785 and 46605378177).
  // This fixture reproduces the race through the fake Linux proc root; the Mac
  // ps path is proven on both chips by beta runs 46612635163 / 46612654662.
  it('stops a server whose identity becomes unreadable while it exits',async()=>{
    const child=spawn('/bin/bash',['-c','trap \'/bin/rm -f "$STATFILE"; /bin/sleep 0.6; exit 0\' TERM; while :; do /bin/sleep 0.2; done'],
      {stdio:'ignore',env:{...process.env,STATFILE:path.join(env.CAMPAIGN_BOARD_PROC_ROOT!,'PID','stat')}}); children.push(child);
    await new Promise(resolve=>setTimeout(resolve,100));
    const proc=path.join(env.CAMPAIGN_BOARD_PROC_ROOT!,String(child.pid));
    fs.mkdirSync(proc,{recursive:true}); fs.symlinkSync(proc,path.join(env.CAMPAIGN_BOARD_PROC_ROOT!,'PID'));
    write(path.join(proc,'stat'),`${child.pid} (server) S ${'0 '.repeat(18)}12345`);
    const identity=spawnSync('/bin/bash',['-c','source "$1"; cb_proc_started "$2"','test',path.join(root,'install/lib/protocol.sh'),String(child.pid)],{env,encoding:'utf8'}).stdout.trim();
    write(path.join(state,'server.json'),JSON.stringify({pid:child.pid,started:identity,port:4313,boardRoot:root}));
    // Async, so this test process reaps the exited server (a blocked event loop
    // would leave a zombie that the fake process table cannot mark as Z).
    const stop=spawn('/bin/bash',[path.join(root,'board.sh'),'stop'],{env}); children.push(stop);
    let stdout='',stderr=''; stop.stdout!.on('data',b=>stdout+=b); stop.stderr!.on('data',b=>stderr+=b);
    const status=await new Promise<number|null>(resolve=>stop.on('close',resolve));
    result({status,stdout,stderr,error:undefined} as any,'STOP_OK');
    expect(fs.existsSync(path.join(state,'server.json'))).toBe(false);
  });
  it('never signals a reused pid',async()=>{const c=await server('different'); result(run('stop'),'STOP_NOT_RUNNING'); expect(()=>process.kill(c.pid!,0)).not.toThrow();});
  it('refuses active stages privately, then force stops the server',async()=>{
    const c=await server(); const data=path.join(home,'data');
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(data)}\n`);
    write(path.join(data,'runs/private-run/run.json'),JSON.stringify({text:'private-content buyer@example.com',stages:[{status:'running'}]}));
    const r=run('stop'); result(r,'STOP_RUN_ACTIVE',10); expect(r.stdout).not.toMatch(/private|buyer@example/);
    expect(()=>process.kill(c.pid!,0)).not.toThrow(); result(run('stop','--force'),'STOP_OK');
    await new Promise(r=>setTimeout(r,100)); expect(c.exitCode!==null||c.signalCode!==null).toBe(true);
  });
  it('escalates to KILL after the TERM grace period for the same identity',async()=>{
    const child=await server(undefined,true); const began=Date.now();
    result(run('stop','--force'),'STOP_OK');
    expect(Date.now()-began).toBeGreaterThanOrEqual(14000);
    await new Promise(r=>setTimeout(r,100)); expect(child.signalCode).toBe('SIGKILL');
  });
  it('reports a port still occupied after KILL and retains the record',async()=>{
    await server(undefined,true);env.CAMPAIGN_BOARD_TEST_PORT_RESULT='1';
    result(run('stop','--force'),'STOP_PORT_BUSY',20);expect(fs.existsSync(path.join(state,'server.json'))).toBe(true);
  });
  it('checks a real loopback listener',async context=>{
    const net=await import('node:net');const listener=net.createServer();
    const opened=await new Promise<boolean>((resolve,reject)=>{listener.once('error',(e:NodeJS.ErrnoException)=>e.code==='EPERM'?resolve(false):reject(e));listener.listen(0,'127.0.0.1',()=>resolve(true));});
    if(!opened){context.skip('Sandbox denies loopback sockets');return;}
    try {
      const port=(listener.address() as import('node:net').AddressInfo).port;
      expect(spawnSync('/usr/bin/perl',[path.join(root,'install/lib/ops.pl'),'port-free',String(port)]).status).toBe(1);
    } finally {await new Promise<void>(resolve=>listener.close(()=>resolve()));}
  });
  it('bounds a stalled connect at five seconds and reports unknown even with stale ECONNREFUSED',()=>{
    const began=Date.now();
    const probe=spawnSync('/usr/bin/perl',['-MIO::Socket::INET','-MErrno=ECONNREFUSED','-e',
      'no warnings "redefine"; *IO::Socket::INET::new=sub { $!=ECONNREFUSED; sleep 30; return undef; }; my $file=shift @ARGV; do $file;',
      path.join(root,'install/lib/ops.pl'),'port-free','4313'],{env,encoding:'utf8',timeout:10000});
    expect(probe.error).toBeUndefined();expect(probe.status,probe.stderr).toBe(2);
    expect(probe.stdout+probe.stderr).toBe('');
    expect(Date.now()-began).toBeGreaterThanOrEqual(4500);expect(Date.now()-began).toBeLessThan(9000);
  });
  it('stops idle servers and ignores corrupt, oversized and unreadable run data',async()=>{
    await server(); const data=path.join(home,'data'); write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(data)}\n`);
    write(path.join(data,'runs/a/run.json'),'{'); write(path.join(data,'runs/b/run.json'),' '.repeat(2*1024*1024+1));
    result(run('stop'),'STOP_OK');
  });
  it('writes only allowlisted support fields and reveals a private file',()=>{
    fullInstall(); write(path.join(root,'scripts/doctor.mjs'),`console.log(JSON.stringify({schema:1,ok:false,checks:[{id:'node',status:'pass',message:'buyer@example.com',details:${JSON.stringify(home+' sk-secret private-content')}},{id:'bad=email',status:'fail'},{id:'sandbox',status:'fail'}]}));process.exitCode=1;`);
    const r=run('support-bundle','--reveal'); result(r,'SUPPORT_OK');
    const folder=path.join(state,'support'), file=path.join(folder,fs.readdirSync(folder)[0]), text=read(file);
    for(const line of text.trim().split('\n')) expect(line).toMatch(/^(?:format|macos|chip|ram_gb|disk_free_gb|version\.(?:node|uv|python|claude)|release_commit|completed\.[a-z0-9][a-z0-9-]{0,39}|phase\.[a-z0-9][a-z0-9-]{0,39}\.(?:status|code)|doctor\.[a-z0-9-]{1,40})=[A-Za-z0-9_.:-]+$/);
    expect(text).not.toMatch(/buyer@|sk-secret|private-content|\/Users\/|attempt|bad=email/); expect(text).not.toContain(home);
    expect(text).toContain('version.claude=2.1.0'); expect(text).toContain('doctor.sandbox=fail');
    expect(fs.statSync(file).mode&0o777).toBe(0o600); expect(fs.statSync(folder).mode&0o777).toBe(0o700);
    expect(read(path.join(base,'open.args'))).toBe('-R\n'+file+'\n');
  });
  it('dry run changes nothing, then removes only owned installation items',()=>{
    fullInstall(); const before=tree(home); result(run('uninstall'),'UNINSTALL_CONFIRM',10); expect(tree(home)).toBe(before);
    result(run('uninstall','--yes'),'UNINSTALL_OK'); expect(fs.existsSync(state)).toBe(false);
    expect(fs.existsSync(path.join(home,'.campaign-council-venv'))).toBe(false);
    expect(fs.existsSync(path.join(home,'Library/Caches/ms-playwright/chromium-1234'))).toBe(false);
    expect(fs.existsSync(path.join(home,'Library/Caches/ms-playwright/ffmpeg-1234'))).toBe(true);
    const name=JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.name'];
    expect(fs.existsSync(path.join(home,'Desktop',name))).toBe(false); expect(read(path.join(home,name))).toBe('buyer replaced this');
    for(const item of ['.npm/keep','.claude/keep','.zshrc','Library/Caches/other/keep']) expect(read(path.join(home,item))).toBe('keep');
    expect(read(path.join(base,'launchctl.calls'))).toContain('bootout gui/');
    result(run('uninstall','--yes'),'UNINSTALL_NOTHING');
  });
  it('always keeps the clients folder and reports the manual Finder choice',()=>{
    fullInstall();const client=path.join(home,'Library/Application Support/Campaign Council Clients/client');
    write(path.join(client,'profile.json'),'{}');write(path.join(client,'data/keep'),'work');
    write(path.join(root,'.env.local'),`CAMPAIGN_COUNCIL_CLIENT_PROFILE=${JSON.stringify(client+'/profile.json')}\nCAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(client+'/data')}\n`);
    const r=run('uninstall','--yes');result(r,'UNINSTALL_OK');expect(read(path.join(client,'data/keep'))).toBe('work');expect(fs.existsSync(root)).toBe(true);
    expect(r.stdout).toContain(JSON.parse(read(path.join(repo,'install/messages-he.json')))['uninstall.folders_kept']);
  });
  it('uninstalls partial installs without Node and preserves an unmarked venv',()=>{
    fs.rmSync(path.join(state,'tools'),{recursive:true});write(path.join(home,'.campaign-council-venv/keep'),'user');
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(read(path.join(home,'.campaign-council-venv/keep'))).toBe('user');
  });
  it('refuses symlink state roots',()=>{
    fs.renameSync(state,state+'-target'); fs.symlinkSync(state+'-target',state); const before=tree(home);
    result(run('uninstall','--yes'),'UNINSTALL_UNSAFE',20); expect(tree(home)).toBe(before);
  });
  it('refuses live servers without changing files',async()=>{await server();const before=tree(home); result(run('uninstall','--yes'),'UNINSTALL_SERVER_RUNNING',10);expect(tree(home)).toBe(before);});
  it('refuses a held step lock',async()=>{
    const lock=path.join(state,'phases/python.lock');write(lock,'');
    const child=spawn('/usr/bin/perl',['-MFcntl=:flock','-e','open my $f,"<",$ARGV[0] or die; flock($f,LOCK_EX) or die; print "ready\\n"; $|=1; sleep 30',lock]); children.push(child);
    await new Promise<void>(r=>child.stdout!.once('data',()=>r())); const before=tree(home);
    result(run('uninstall','--yes'),'UNINSTALL_BUSY',10);expect(tree(home)).toBe(before);
  });
  it('keeps symlinked removal targets and an unregistered board',()=>{
    fullInstall(); const venv=path.join(home,'.campaign-council-venv');fs.renameSync(venv,venv+'-other');fs.symlinkSync(venv+'-other',venv);
    write(path.join(state,'install-state.json'),JSON.stringify({boardRoot:'/unrelated'}));
    result(run('uninstall','--yes'),'UNINSTALL_OK');expect(fs.existsSync(root)).toBe(true);expect(fs.existsSync(venv+'-other')).toBe(true);
  });
});

describe('maintenance static contract',()=>{
  it('ships an environment example without expansion syntax or home shortcut tokens',()=>{
    const example=read(path.join(repo,'.env.example'));
    expect(example).not.toMatch(/[$\\]/);
    expect(example.split(/[ \t\r\n"'`=:#,;]+/).some(token=>token.startsWith('~'))).toBe(false);
  });
  it.each(['kill -TERM -"$pid"','kill -- -$pid','kill -9 -123','kill "-$pid"'])('recognizes a forbidden group signal: %s',text=>{
    expect(text).toMatch(/\bkill\s+(?:(?:-s\s+\w+|-(?:TERM|KILL|INT|HUP|[0-9]+))\s+)?(?:--\s+)?["']?-(?:["']?\$|[1-9]\d*\b)/);
  });
  it('rejects root before loading any checkout library',()=>{
    const source=read(path.join(repo,'board.sh'));
    const guard=source.indexOf('if [ "$(/usr/bin/id -u)" = 0 ]');
    expect(guard).toBeGreaterThan(0);expect(guard).toBeLessThan(source.indexOf('source '));
    expect(source.slice(guard,source.indexOf('source '))).toContain('RUN_AS_ROOT');
  });
  it('uses no privileged tools, package runners or group signals',()=>{
    for(const name of ['install/mac/ops.sh','install/lib/ops.pl','install/lib/server.sh','install/lib/support.mjs','install/mac/launcher.template.sh']) {
      const text=read(path.join(repo,name));
      expect(text).not.toMatch(/\bsudo\b|\bnpx\b|launchctl\s+print|\bkill\s+(?:(?:-s\s+\w+|-(?:TERM|KILL|INT|HUP|[0-9]+))\s+)?(?:--\s+)?["']?-(?:["']?\$|[1-9]\d*\b)/);
      expect(text).not.toMatch(/[\u0590-\u05ff\u2013\u2014]/);
    }
  });
});
