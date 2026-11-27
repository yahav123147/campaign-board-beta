import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repo = process.cwd(), attempt = 'a'.repeat(32);
let base: string, root: string, state: string, env: NodeJS.ProcessEnv;
const read = (file: string) => fs.readFileSync(file, 'utf8');
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function run(body: string) {
  return spawnSync('/bin/bash', ['-c', `source "$1/install/lib/protocol.sh"; source "$1/install/lib/install-state.sh"; cb_board_root=$2; ${body}`, 'test', repo, root], {env,encoding:'utf8'});
}
function write(file: string, text: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file,text,{mode});
}
function fake(name: string, body: string) {
  const file=path.join(base,name); write(file,`#!/bin/bash\n${body}\n`,0o700); env[`CAMPAIGN_BOARD_${name.toUpperCase()}`]=file;
}
function stored() {
  write(path.join(state,'phases/configure.current'),attempt+'\n');
  write(path.join(state,'phases/configure.json'),JSON.stringify({attempt,status:'ok',exitCode:0,startedAt:'2026-01-01T00:00:00Z',endedAt:'2026-01-01T00:01:00Z',last:`@@board step=configure status=ok code=CONFIGURE_OK attempt=${attempt}`},null,2)+'\n');
}
function record() { const r=run('cb_install_record doctor'); expect(r.status,r.stderr).toBe(0); return JSON.parse(read(path.join(state,'install-state.json'))); }
describe.skipIf(process.platform==='win32')('completion provenance',()=>{
  beforeEach(()=>{
    base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'install-identity-')));
    root=path.join(base,'board'); state=path.join(base,'state'); fs.mkdirSync(root); fs.mkdirSync(state);
    env={...process.env,CAMPAIGN_BOARD_TEST:'1',CAMPAIGN_BOARD_STATE_DIR:state};
    write(path.join(root,'.git/HEAD'),'ref: refs/heads/main\n'); write(path.join(root,'.git/refs/heads/main'),'1'.repeat(40)+'\n');
    write(path.join(base,'developer/usr/bin/git'),'installed',0o700);
    write(path.join(base,'commit'),'1'.repeat(40)); write(path.join(base,'toplevel'),root);
    fake('xcode_select',`echo ${quote(path.join(base,'developer'))}`);
    fake('git',`echo "$GIT_CEILING_DIRECTORIES" >> ${quote(path.join(base,'git-calls'))}; case "$*" in *--show-toplevel) cat ${quote(path.join(base,'toplevel'))};; *HEAD) cat ${quote(path.join(base,'commit'))};; *) exit 1;; esac`);
  });
  afterEach(()=>fs.rmSync(base,{recursive:true,force:true}));
  it('keeps preflight and clt completion across tools installation without invoking tools',()=>{
    fake('xcode_select',`echo called >> ${quote(path.join(base,'xcode-calls'))}; exit 1`);
    env.DEVELOPER_DIR='/.';
    expect(run('cb_install_record platform').status).toBe(0);
    stored();
    for (const file of ['current','json']) {
      write(path.join(state,`phases/clt.${file}`),read(path.join(state,`phases/configure.${file}`)).replaceAll('configure','clt'));
    }
    expect(run(`cb_install_attempt_identity clt ${attempt}`).status).toBe(0);
    const before=record().releaseCommit;
    fake('xcode_select',`echo called >> ${quote(path.join(base,'xcode-calls'))}; echo ${quote(path.join(base,'developer'))}`);
    expect(run('cb_install_record_stored clt').status).toBe(0);
    const after=record(); expect(before).toBe('1'.repeat(40)); expect(after.releaseCommit).toBe(before);
    expect(after.completedSteps.map((s: {step:string})=>s.step)).toEqual(['platform','doctor','clt']);
    expect(fs.existsSync(path.join(base,'git-calls'))).toBe(false);
    expect(fs.existsSync(path.join(base,'xcode-calls'))).toBe(false);
  });
  it.each([40,64])('reads a detached %s-hex HEAD',length=>{
    write(path.join(root,'.git/HEAD'),'a'.repeat(length)+'\n'); expect(record().releaseCommit).toBe('a'.repeat(length));
  });
  it.each([41,63])('rejects a %s-hex HEAD',length=>{
    write(path.join(root,'.git/HEAD'),'a'.repeat(length)+'\n'); expect(record().releaseCommit).toBe('unknown');
  });
  it.each([false,true])('reads worktree common refs (packed %s)',packed=>{
    fs.rmSync(path.join(root,'.git'),{recursive:true});
    write(path.join(root,'.git'),'gitdir: ../common/worktrees/board\n');
    write(path.join(base,'common/worktrees/board/HEAD'),'ref: refs/heads/topic\n');
    write(path.join(base,'common/worktrees/board/commondir'),'../..\n');
    write(path.join(base,packed?'common/packed-refs':'common/refs/heads/topic'),packed?'# pack-refs\n'+'b'.repeat(40)+' refs/heads/topic\n':'b'.repeat(40)+'\n');
    expect(record().releaseCommit).toBe('b'.repeat(40));
  });
  it('does not discover a containing repository',()=>{
    fs.rmSync(path.join(root,'.git'),{recursive:true}); write(path.join(base,'.git/HEAD'),'a'.repeat(40)+'\n');
    expect(record().releaseCommit).toBe('unknown'); expect(fs.existsSync(path.join(base,'git-calls'))).toBe(false);
  });
  it('prunes only other identities for the same step when writing a new attempt',()=>{
    stored(); const previous='b'.repeat(32);
    write(path.join(state,`phases/configure.${previous}.identity.json`),'old');
    write(path.join(state,`phases/clt.${previous}.identity.json`),'keep');
    expect(run(`cb_install_attempt_identity configure ${attempt}`).status).toBe(0);
    expect(fs.existsSync(path.join(state,`phases/configure.${previous}.identity.json`))).toBe(false);
    expect(read(path.join(state,`phases/clt.${previous}.identity.json`))).toBe('keep');
  });
  it('reconciles only an attempt with the same checkout and release',()=>{
    stored(); const r=run(`cb_install_attempt_identity configure ${attempt}`); expect(r.status,r.stderr).toBe(0);
    const identity=path.join(state,`phases/configure.${attempt}.identity.json`);
    expect(JSON.parse(read(identity))).toEqual({boardRoot:root,releaseCommit:'1'.repeat(40)});
    expect(fs.statSync(identity).mode&0o777).toBe(0o600);
    const originalRoot=root; root=path.join(base,'other-board'); fs.mkdirSync(root); write(path.join(root,'.git/HEAD'),'ref: refs/heads/main\n'); write(path.join(root,'.git/refs/heads/main'),'1'.repeat(40)+'\n'); write(path.join(base,'toplevel'),root);
    expect(run('cb_install_record_stored configure').status).toBe(0);
    expect(fs.existsSync(path.join(state,'install-state.json'))).toBe(false);
    root=originalRoot; write(path.join(base,'toplevel'),root); write(path.join(root,'.git/refs/heads/main'),'2'.repeat(40));
    expect(run('cb_install_record_stored configure').status).toBe(0);
    expect(fs.existsSync(path.join(state,'install-state.json'))).toBe(false);
    write(path.join(root,'.git/refs/heads/main'),'1'.repeat(40)); expect(run('cb_install_record_stored configure').status).toBe(0);
    expect(JSON.parse(read(path.join(state,'install-state.json'))).completedSteps[0].step).toBe('configure');
  });
  it('ignores legacy stored success without identity',()=>{
    stored(); expect(run('cb_install_record_stored configure').status).toBe(0);
    expect(fs.existsSync(path.join(state,'install-state.json'))).toBe(false);
  });
});
