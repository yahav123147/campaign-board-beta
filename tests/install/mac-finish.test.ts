import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCheck, diskCheck } from "../../scripts/doctor.mjs";

// Native completion commands and concurrent suite workers can exceed 5 seconds.
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const repo = process.cwd();
const read = (file: string) => fs.readFileSync(file, "utf8");
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let base: string, root: string, state: string, env: NodeJS.ProcessEnv, node: string;
function write(file: string, text: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode });
}
function fake(name: string, body: string) {
  const file = path.join(base, name); write(file, `#!/bin/bash\n${body}\n`, 0o700);
  env[`CAMPAIGN_BOARD_${name.toUpperCase()}`] = file; return file;
}
function command(...args: string[]) {
  return spawnSync("/bin/bash", [path.join(root, "board.sh"), ...args], { env, encoding: "utf8", timeout: 45000 });
}
function configure() {
  return spawnSync("/bin/bash", [path.join(root, "install/steps/configure.sh")], { env, encoding: "utf8", timeout: 45000 });
}
function result(r: ReturnType<typeof command>, code: string, status = 0) {
  expect(r.error).toBeUndefined(); expect(r.status, r.stdout + r.stderr).toBe(status);
  expect(r.stderr).toBe(""); expect(r.stdout.match(/^@@board .+$/gm)).toHaveLength(1);
  expect(r.stdout).toContain(`code=${code}`);
}
function launch() {
  return spawnSync("/bin/bash", [launcher()], { env, encoding: "utf8", timeout: 45000 });
}
// Early lock errors occur before the generated server settings are consumed.
function launchTemplate() {
  return spawnSync('/bin/bash', ['-c', 'cb_board_root=$1; cb_state=$2; source "$cb_board_root/install/mac/launcher.template.sh"', 'test', root, state], {env, encoding:'utf8', timeout:45000});
}
function launcher(home = false) {
  const catalog = JSON.parse(read(path.join(root, "install/messages-he.json")));
  return path.join(state, home ? "" : "Desktop", catalog["launcher.name"]);
}

describe.skipIf(process.platform !== "darwin")("Mac configure and launch completion", () => {
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mac-finish \u05d1 test ")));
    root = path.join(base, "board"); state = path.join(base, "home \u05d1");
    fs.mkdirSync(path.join(state, "Desktop"), { recursive: true });
    fs.cpSync(path.join(repo, "install"), path.join(root, "install"), { recursive: true });
    fs.copyFileSync(path.join(repo, "board.sh"), path.join(root, "board.sh"));
    // These launcher tests exercise lifecycle, not ps permissions. The protocol
    // identity helper has its own tests; supply a deterministic process oracle.
    fs.appendFileSync(path.join(root, "install/lib/protocol.sh"), `\ncb_proc_started() { /usr/bin/perl -e 'exit(kill(0,$ARGV[0]) ? 0 : 1)' "$1" || return 1; printf "fixture:%s\\n" "$1"; }\n`);
    env = { ...process.env, HOME: state, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_HTTP_SECONDS: "1", TEST_KEEP: "kept", NODE_OPTIONS: "--no-warnings", ANTHROPIC_API_KEY: "do-not-pass", npm_config_registry: "https://invalid.example" };
    fake("sysctl", "echo 1");
    const cli = fake("claude", "exit 0");
    write(path.join(state, "env"), `export PATH=/usr/bin:/bin\nexport CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(cli)}\nexport NODE_EXTRA_CA_CERTS=${quote(path.join(base, "ca.pem"))}\nexport npm_config_cafile=${quote(path.join(base, "ca.pem"))}\n`);
    write(path.join(base, "ca.pem"), read(path.join(repo, "tests/install/fixtures/root-0.txt")));
    const version = JSON.parse(read(path.join(root, "install/tools.lock.json"))).node.version;
    node = path.join(state, `tools/node-v${version}-darwin-arm64/bin/node`);
    write(node, `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const base = ${JSON.stringify(base)}, args = process.argv.slice(2);
if (args[0] === '--version') { console.log('v${version}'); process.exit(0); }
if (args[0]?.endsWith('/scripts/configure-client.mjs') && !fs.existsSync(base + '/real-configure')) {
 fs.writeFileSync(base + '/configure-call.json', JSON.stringify({args, env:process.env, cwd:process.cwd()}));
 const code = fs.existsSync(base + '/configure-code') ? fs.readFileSync(base + '/configure-code', 'utf8') : 'CONFIGURE_OK';
 const status = code === 'CONFIGURE_OK' ? 'ok' : code === 'CONFIGURE_MANY' ? 'need-user' : 'fail';
 if (status === 'ok' && !fs.existsSync(process.cwd() + '/.env.local')) fs.writeFileSync(process.cwd() + '/.env.local', 'KEEP=original\\nPREVIEW_PORT="4326"\\n');
 console.log('untrusted buyer@example.com');
 console.log('@@board step=configure status=' + status + ' code=' + code);
 process.exit(status === 'ok' ? 0 : status === 'need-user' ? 10 : 20);
}
if (args[0]?.endsWith('/scripts/configure-client.mjs')) {
 const r = cp.spawnSync(${JSON.stringify(process.execPath)}, [base + '/configure-runner.mjs', ...args.slice(1)], {stdio:'inherit'}); process.exit(r.status ?? 2);
}
if (args[0]?.endsWith('/scripts/doctor.mjs')) {
 fs.writeFileSync(base + '/doctor-call.json', JSON.stringify({args, env:process.env}));
 if (fs.existsSync(base + '/doctor-json')) {
   const report = fs.readFileSync(base + '/doctor-json', 'utf8'); console.log(report);
   let ok = false; try { ok = JSON.parse(report).ok === true; } catch {}
   process.exit(ok ? 0 : 1);
 }
 console.log(JSON.stringify({schema:1,ok:true,checks:[{id:'node',status:'pass'}]})); process.exit(0);
}
if (args[1] === 'configure-present' && !fs.existsSync(base + '/real-configure')) process.exit(0);
if (args[1] === 'port') { console.log(fs.existsSync(base + '/port-busy') ? '4311' : '4310'); process.exit(0); }
const r = cp.spawnSync(${JSON.stringify(process.execPath)}, args, {stdio:'inherit'}); process.exit(r.status ?? 2);
`, 0o700);
    fake("open", `printf '%s\\n' "$@" > ${quote(path.join(base, "open.args"))}; [ ! -f ${quote(path.join(base, "open-fail"))} ]`);
    fake("caffeinate", `printf '%s\\n' "$@" > ${quote(path.join(base, "caffeinate.args"))}`);
    fake("curl", `printf '%s\\n' "$@" > ${quote(path.join(base, "curl.args"))}; if [ -f ${quote(path.join(base, "http-fail"))} ]; then echo 503; else echo 200; fi`);
    write(path.join(root, "node_modules/.bin/next"), `#!/bin/bash\nprintf '%s\\n' "$@" > ${quote(path.join(base, "next.args"))}\nprintf '%s\\n' "$TEST_KEEP" "$PATH" > ${quote(path.join(base, "next.env"))}\nprintf '%s' "\${NEXT_TELEMETRY_DISABLED-unset}" > ${quote(path.join(base, "next.telemetry"))}\nsleep 2\n`, 0o700);
    write(path.join(state, "answers.json"), '{"name":"Private business","fact":"Private fact"}');
    write(path.join(root, ".env.local"), 'KEEP=original\nPREVIEW_PORT="4326"\n');
  });
  afterEach(() => { fs.chmodSync(path.join(state, "Desktop"), 0o700); fs.rmSync(base, { recursive: true, force: true }); });


  it("answers-ready retains answers until explicit replacement and validates the current configuration", () => {
    const answers = read(path.join(state, "answers.json"));
    result(command("answers-ready"), "ANSWERS_RETAINED");
    expect(read(path.join(state, "answers.json"))).toBe(answers);
    result(command("answers-ready", "--replace"), "ANSWERS_NONE");
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
    expect(fs.statSync(state).mode & 0o777).toBe(0o700);
    result(command("answers-ready"), "CONFIGURE_READY");
    fs.unlinkSync(path.join(root, ".env.local"));
    result(command("answers-ready"), "ANSWERS_NONE");
    write(path.join(base, "keep"), "private");
    fs.symlinkSync(path.join(base, "keep"), path.join(state, "answers.json"));
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
    expect(read(path.join(base, "keep"))).toBe("private");
    fs.unlinkSync(path.join(state, "answers.json"));
    fs.mkdirSync(path.join(state, "answers.json"));
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
  });
  it("never replaces hard-linked answers", () => {
    fs.linkSync(path.join(state, "answers.json"), path.join(base, "keep"));
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
    result(command("answers-ready", "--replace"), "ANSWERS_UNSAFE", 10);
    expect(read(path.join(base, "keep"))).toContain("Private business");
  });
  it.each(["busy", "timeout"])("answers-ready reports configure verification %s without asking again", kind => {
    fs.unlinkSync(path.join(state, "answers.json"));
    const original = read(path.join(root, ".env.local"));
    const helper = path.join(root, "install/lib/mac-steps.sh");
    // Shorten only the copied fixture's bound; exercise its real process timeout.
    if (kind === "timeout") write(helper, read(helper).replace('local cb_seconds=$1', 'local cb_seconds=1'));
    write(node, read(node).replace("if (args[1] === 'configure-present'", kind === "busy"
      ? "if (args[1] === 'configure-present') process.exit(10);\nif (args[1] === 'configure-present'"
      : "if (args[1] === 'configure-present') cp.spawnSync('/bin/sleep', ['5']);\nif (args[1] === 'configure-present'"));
    const r = command("answers-ready");
    result(r, kind === "busy" ? "CONFIGURE_BUSY" : "PROTOCOL_ERROR", kind === "busy" ? 10 : 20);
    expect(r.stdout).toContain(`status=${kind === "busy" ? "need-user" : "fail"}`);
    expect(r.stdout).not.toContain("ANSWERS_NONE");
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
    expect(read(path.join(root, ".env.local"))).toBe(original);
  });
  it("answers-ready refuses a FIFO state path without blocking", () => {
    const fifo = path.join(base, "state-fifo");
    expect(spawnSync("/usr/bin/mkfifo", [fifo]).status).toBe(0);
    env.CAMPAIGN_BOARD_STATE_DIR = fifo;
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
  });
  it("answers-ready refuses a linked or foreign state directory", () => {
    const linked = path.join(base, "linked"); fs.symlinkSync(state, linked);
    env.CAMPAIGN_BOARD_STATE_DIR = linked;
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(true);
    env.CAMPAIGN_BOARD_STATE_DIR = "/private/tmp";
    result(command("answers-ready"), "ANSWERS_UNSAFE", 10);
  });

  it.each([false,true])('publishes a private server record, reuses its port and cleans only its own record (replace %s)',async replace=>{
    // Keep the server alive until reuse is checked, even on a heavily loaded host.
    const release=path.join(base,'release-server');
    write(path.join(root,'node_modules/.bin/next'),`#!/bin/bash\nwhile [ ! -f ${quote(release)} ]; do /bin/sleep 0.1; done\n`,0o700);
    result(command('launcher'),'LAUNCHER_OK');
    const child=spawn('/bin/bash',[launcher()],{env,stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
    const done=new Promise<number|null>(resolve=>child.once('exit',resolve));
    try {
      const record=path.join(state,'server.json');
      const deadline=Date.now()+30000;
      while(!fs.existsSync(record)&&child.exitCode===null&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,50));
      expect(fs.existsSync(record),output).toBe(true);
      const saved=JSON.parse(read(record));
      expect(saved).toEqual({pid:expect.any(Number),started:`fixture:${saved.pid}`,port:4310,boardRoot:root});
      expect(fs.statSync(record).mode&0o777).toBe(0o600);
      const second=launch();expect(second.status,second.stdout+second.stderr).toBe(0);
      expect(second.stdout).toContain(JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.already_open']);
      expect(JSON.parse(read(record))).toEqual(saved);
      if(replace) write(record,JSON.stringify({...saved,pid:99999999}));
      write(release,'');
      expect(await done,output).toBe(0);
      expect(fs.existsSync(record)).toBe(replace);
    } finally { write(release,'');if(child.exitCode===null) {child.kill('SIGTERM');await done;} }
  });

  it('reports already starting during doctor while leaving the server lock available',async()=>{
    const stub=read(node).replace("fs.writeFileSync(base + '/doctor-call.json'", "if (fs.existsSync(base + '/pause-doctor')) cp.spawnSync('/bin/sleep',['3']);\n fs.writeFileSync(base + '/doctor-call.json'");
    write(node,stub,0o700);write(path.join(base,'pause-doctor'),'');
    result(command('launcher'),'LAUNCHER_OK');
    const child=spawn('/bin/bash',[launcher()],{env,stdio:'ignore'});
    const done=new Promise(resolve=>child.on('close',resolve));
    try {
      for(let i=0;i<200&&!fs.existsSync(path.join(state,'starting.lock'));i++)await new Promise(r=>setTimeout(r,10));
      await new Promise(r=>setTimeout(r,150));
      const second=launch();expect(second.status).toBe(0);
      expect(second.stdout).toContain(JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.already_starting']);
      const probe=spawnSync('/usr/bin/perl',['-MFcntl=:flock','-e','open my $f,"<",$ARGV[0] or die; flock($f,LOCK_EX|LOCK_NB) or exit 1',path.join(state,'server.lock')]);expect(probe.status).toBe(0);
    } finally { await done; }
  });

  it.each(['gate','server','liveness'])('prints a failure for launcher %s errors',kind=>{
    const helper=path.join(root,'install/lib/server.sh');
    fs.appendFileSync(helper,kind==='gate'?'\ncb_maintenance_lock() { return 2; }\n':kind==='server'?'\ncb_server_lock() { return 2; }\n':'\ncb_server_read() { return 0; }; cb_server_live() { return 2; }\n');
    const r=launchTemplate();expect(r.status).toBe(20);expect(r.stdout).toContain(JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.failed']);
  });

  it('prints a failure for an unsafe startup lock',()=>{
    const target=path.join(base,'foreign-lock');write(target,'keep');fs.symlinkSync(target,path.join(state,'starting.lock'));
    const r=launchTemplate();expect(r.status).toBe(20);expect(r.stdout).toContain(JSON.parse(read(path.join(root,'install/messages-he.json')))['launcher.failed']);
    expect(read(target)).toBe('keep');
  });

  function realConfigure() {
    write(path.join(base, "real-configure"), "");
    fs.unlinkSync(path.join(root, ".env.local"));
    for (const item of [".env.example", "config", "types", "templates", "vendor/landing-skill", "assets/fonts/Heebo.ttf", "lib/platformAcceptance.mjs", "orchestrator/claudeBin.mjs", "scripts/doctor.mjs", "scripts/browser-executable.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(root, item)), {recursive:true});
      fs.cpSync(path.join(repo, item), path.join(root, item), {recursive:true});
    }
    fs.symlinkSync(path.join(repo, "node_modules/typescript"), path.join(root, "node_modules/typescript"));
    fs.symlinkSync(path.join(repo, "node_modules/@next"), path.join(root, "node_modules/@next"));
    fs.copyFileSync(path.join(repo, "scripts/configure-client.mjs"), path.join(root, "scripts/configure-client.mjs"));
    write(path.join(base, "configure-runner.mjs"), `import {runConfigure} from ${JSON.stringify("file://" + path.join(root, "scripts/configure-client.mjs"))};
process.exitCode = await runConfigure([...process.argv.slice(2), '--preview-port', '4399'], {projectRoot:${JSON.stringify(root)}, home:${JSON.stringify(state)}, run:async()=>{}});`);
  }
  it.each(['Private business', '\u05e2\u05e1\u05e7'])('recovers a configure process killed inside npm for %s', name => {
    realConfigure();
    write(path.join(state,'answers.json'),JSON.stringify({name,fact:'Private fact'}));
    const runner=path.join(base,'configure-runner.mjs'), original=read(runner);
    write(runner,original.replace('run:async()=>{}', "run:async(command)=>{if(command==='npm') process.kill(process.pid,'SIGKILL')}"));
    result(configure(),'CONFIGURE_FAILED',20);
    const clients=path.join(state,'Library/Application Support/Campaign Council Clients');
    const [first]=fs.readdirSync(clients);
    const marker=path.join(clients,first,'.incomplete');
    expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(root,'.env.local'))).toBe(false);
    const retained = read(path.join(state, 'answers.json'));
    result(command('answers-ready'), 'ANSWERS_RETAINED');
    expect(read(path.join(state, 'answers.json'))).toBe(retained);
    write(runner,original); result(configure(),'CONFIGURE_OK');
    expect(fs.readdirSync(clients)).toEqual([first]);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(false);
  });
  it('retries after the claimed tree loses its marker during interrupted deletion',()=>{
    realConfigure();
    const runner=path.join(base,'configure-runner.mjs'), original=read(runner);
    write(runner,original.replace('run:async()=>{}', "run:async(command)=>{if(command==='npm') process.kill(process.pid,'SIGKILL')}"));
    result(configure(),'CONFIGURE_FAILED',20);
    const clients=path.join(state,'Library/Application Support/Campaign Council Clients');
    // Instrument the real filesystem operation in the test process only.
    write(runner,`import fs from 'node:fs/promises';
const remove=fs.rm; fs.rm=async(file,...args)=>{
  if(String(file).includes('.removing-') || String(file).endsWith('/private-business')) {
    await fs.unlink(String(file)+'/.incomplete'); process.kill(process.pid,'SIGKILL');
  }
  return remove(file,...args);
};\n`+original);
    result(configure(),'CONFIGURE_FAILED',20);
    const [claimed]=fs.readdirSync(clients);
    expect(claimed).toMatch(/^\.private-business\.removing-[0-9a-f]{16}$/);
    expect(fs.existsSync(path.join(clients,claimed,'.incomplete'))).toBe(false);
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(true);
    write(runner,original); result(configure(),'CONFIGURE_OK');
    expect(fs.readdirSync(clients)).toEqual(['private-business']);
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(false);
  });
  it.each(['missing-marker','public-marker','symlink-marker','symlink-directory','other-answers','other-checkout'])('preserves an interrupted directory with %s',kind=>{
    realConfigure();
    const runner=path.join(base,'configure-runner.mjs'), original=read(runner);
    write(runner,original.replace('run:async()=>{}', "run:async(command)=>{if(command==='npm') process.kill(process.pid,'SIGKILL')}"));
    result(configure(),'CONFIGURE_FAILED',20); write(runner,original);
    const directory=path.join(state,'Library/Application Support/Campaign Council Clients/private-business');
    const marker=path.join(directory,'.incomplete'), sentinel=path.join(directory,'sentinel');
    write(sentinel,'preserve');
    if(kind==='missing-marker') fs.unlinkSync(marker);
    if(kind==='public-marker') fs.chmodSync(marker,0o644);
    if(kind==='symlink-marker') { const target=path.join(base,'marker'); fs.renameSync(marker,target); fs.symlinkSync(target,marker); }
    if(kind==='symlink-directory') { const target=path.join(base,'client'); fs.renameSync(directory,target); fs.symlinkSync(target,directory); }
    if(kind==='other-answers') write(path.join(state,'answers.json'),'{"name":"Private business","fact":"Changed fact"}');
    if(kind==='other-checkout') { const next=root+'-other'; fs.renameSync(root,next); write(runner,original.replaceAll(root,next)); root=next; }
    const r=configure(); expect(r.status).toBe(20);
    expect(read(sentinel)).toBe('preserve');
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(true);
  });
  it('recovers a configure process killed immediately after publication',()=>{
    realConfigure();
    const runner=path.join(base,'configure-runner.mjs'), original=read(runner);
    write(runner,`import fs from 'node:fs/promises';
const link=fs.link; fs.link=async(...args)=>{await link(...args); process.kill(process.pid,'SIGKILL')};
`+original);
    result(configure(),'CONFIGURE_FAILED',20);
    expect(fs.statSync(path.join(root,'.env.local')).nlink).toBe(2);
    write(runner,original); result(configure(),'CONFIGURE_PRESENT');
    expect(fs.statSync(path.join(root,'.env.local')).nlink).toBe(1);
    expect(fs.existsSync(path.join(state,'Library/Application Support/Campaign Council Clients/private-business/.incomplete'))).toBe(false);
    expect(fs.readdirSync(root).filter(name=>/^\.env\.local\..*\.tmp$/.test(name))).toEqual([]);
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(false);
  });
  it('refuses an unrelated hard link during resume',()=>{
    realConfigure(); result(configure(),'CONFIGURE_OK');
    fs.linkSync(path.join(root,'.env.local'),path.join(base,'unrelated'));
    result(configure(),'CONFIGURE_FAILED',20);
    expect(fs.existsSync(path.join(base,'unrelated'))).toBe(true);
  });
  it('parses the saved profile without inherited Next environment values',()=>{
    realConfigure(); result(configure(),'CONFIGURE_OK');
    const r=spawnSync(process.execPath,[path.join(root,'install/lib/finish.mjs'),'configure-present',root],{
      encoding:'utf8',env:{...process.env,CAMPAIGN_COUNCIL_CLAUDE_BIN:'/tmp/$CAMPAIGN_COUNCIL_CLAUDE_BIN/claude',CAMPAIGN_COUNCIL_CLIENT_PROFILE:'/missing/profile.json'},
    });
    expect(r.status,r.stderr).toBe(0); expect(r.stderr).toBe('');
  });
  it.each([false,true])('maps resume lock contention to CONFIGURE_BUSY (answers %s)',answers=>{
    realConfigure(); result(configure(),'CONFIGURE_OK');
    if(answers) write(path.join(state,'answers.json'),'{"name":"Private business","fact":"Private fact"}');
    const helper=path.join(root,'install/lib/finish.mjs');
    write(helper,read(helper).replace("if (command === 'configure-present') {", "if (command === 'configure-present') { throw Object.assign(new Error(), {code:'CONFIGURE_BUSY'});"));
    result(configure(),'CONFIGURE_BUSY',10);
    expect(fs.existsSync(path.join(state,'answers.json'))).toBe(answers);
  });
  it("resumes real configure after success without answers", () => {
    realConfigure(); result(configure(), "CONFIGURE_OK");
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
    const original = read(path.join(root, ".env.local"));
    result(command("answers-ready"), "CONFIGURE_READY");
    result(configure(), "CONFIGURE_PRESENT");
    expect(read(path.join(root, ".env.local"))).toBe(original);
  });
  it("configures a fresh checkout despite retained successful phase state", () => {
    result(configure(), "CONFIGURE_OK");
    const attempt = "a".repeat(32);
    write(path.join(state, "phases/configure.current"), attempt + "\n");
    write(path.join(state, "phases/configure.json"), JSON.stringify({attempt, status:"ok", exitCode:0, startedAt:"2026-01-01T00:00:00Z", endedAt:"2026-01-01T00:01:00Z", last:`@@board step=configure status=ok code=CONFIGURE_OK attempt=${attempt}`}, null, 2) + "\n");
    fs.unlinkSync(path.join(root, ".env.local"));
    fs.unlinkSync(path.join(base, "configure-call.json"));
    result(command("status", "configure"), "CONFIGURE_OK");
    result(command("answers-ready"), "ANSWERS_NONE");
    write(path.join(state, "answers.json"), '{"name":"Private business","fact":"Private fact"}');
    result(configure(), "CONFIGURE_OK");
    expect(JSON.parse(read(path.join(base, "configure-call.json"))).args).toContain("--answers");
    expect(fs.existsSync(path.join(root, ".env.local"))).toBe(true);
  });
  it("removes answers before a failed Claude write and retries the real profile", () => {
    realConfigure();
    const helper = path.join(root, "install/lib/finish.mjs"), original = read(helper);
    write(helper, original.replace("if (command === 'claude-env') {", "if (command === 'claude-env') { throw new Error();"));
    result(configure(), "CONFIGURE_FAILED", 20);
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
    write(helper, original); result(configure(), "CONFIGURE_PRESENT");
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
  });
  it.each([false, true])("validates an interrupted real configure against its answers (mismatch %s)", mismatch => {
    realConfigure(); const answers = read(path.join(state, "answers.json"));
    result(configure(), "CONFIGURE_OK");
    write(path.join(state, "answers.json"), mismatch ? '{"name":"Another buyer","fact":"Different fact"}' : answers);
    result(configure(), mismatch ? "CONFIGURE_EXISTS" : "CONFIGURE_PRESENT", mismatch ? 20 : 0);
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(mismatch);
  });
  it("rejects an invalid existing real profile", () => {
    realConfigure(); result(configure(), "CONFIGURE_OK");
    const profile = path.join(state, "Library/Application Support/Campaign Council Clients/private-business/profile.json");
    write(profile, '{}'); result(configure(), "CONFIGURE_FAILED", 20);
  });
  it("rejects an unrepresentable Claude path before configuration changes", () => {
    const cli = fake("cli'\"`\\n", "exit 0");
    write(path.join(state, "env"), `export CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(cli)}\n`);
    const original = read(path.join(root, ".env.local"));
    result(configure(), "CONFIGURE_FAILED", 20);
    expect(fs.existsSync(path.join(base, "configure-call.json"))).toBe(false);
    expect(read(path.join(root, ".env.local"))).toBe(original);
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(true);
  });
  it.each([
    ["1", "github-hosted", true], ["1", "self-hosted", false],
    ["", "github-hosted", false], ["1", "", false],
  ])("forwards CI resource flags only for an opted-in hosted Mac: %s %s", async (flag, runner, allowed) => {
    env.CAMPAIGN_BOARD_CI_RUNNER = String(flag);
    env.RUNNER_ENVIRONMENT = String(runner);
    result(command("doctor"), "DOCTOR_OK");
    const received = JSON.parse(read(path.join(base, "doctor-call.json"))).env;
    expect(received.CAMPAIGN_BOARD_CI_RUNNER).toBe(allowed ? "1" : undefined);
    expect(received.RUNNER_ENVIRONMENT).toBe(allowed ? "github-hosted" : undefined);
    expect(received.ANTHROPIC_API_KEY).toBeUndefined();
    expect(received.CAMPAIGN_BOARD_TEST).toBeUndefined();
    expect(received.NODE_OPTIONS).toBeUndefined();
    expect((await memoryCheck({ root: repo, env: received, totalmem: () => 7 * 2 ** 30 })).status).toBe(allowed ? "warn" : "fail");
    expect((await diskCheck({ root: repo, platform: "darwin", env: received,
      statfs: async () => ({ bavail: 14 * 2 ** 30, bsize: 1 }) })).status).toBe(allowed ? "warn" : "fail");
  });

  it.each(['exit 1', "printf 'invalid name\\n'", "printf '\\n'", "printf 'valid-name\\n'; exit 1"])("keeps finish helpers working without USER/LOGNAME when account lookup is %s", lookup => {
    // Replace only id -un in the copied fixture, not the host account lookup.
    const script = path.join(root, 'install/mac/finish.sh');
    const id = fake('account-id', lookup);
    expect(read(script)).toContain('/usr/bin/id -un');
    write(script, read(script).replace('/usr/bin/id -un', `${quote(id)} -un`));
    env.USER = 'caller-account'; env.LOGNAME = 'caller-account';
    result(configure(), 'CONFIGURE_OK');
    result(command('doctor'), 'DOCTOR_OK');
    result(command('launcher'), 'LAUNCHER_OK');
    result(command('first-start'), 'FIRST_START_OK');
    for (const name of ['configure', 'doctor']) {
      const received = JSON.parse(read(path.join(base, `${name}-call.json`))).env;
      expect(received.USER).toBeUndefined();
      expect(received.LOGNAME).toBeUndefined();
    }
  });
  // Claude Code on macOS finds its login in the Keychain by the USER account
  // name; without USER, `claude auth status` reports loggedIn false even for a
  // logged-in buyer (Job M part 2 on macos-15-intel, beta 46599883479).
  it.each([["unset"], ["foreign"]])("gives doctor the real account USER and LOGNAME when the caller's is %s", (mode) => {
    if (mode === "unset") { delete env.USER; delete env.LOGNAME; }
    else { env.USER = "someone-else"; env.LOGNAME = "someone-else"; }
    result(command("doctor"), "DOCTOR_OK");
    const received = JSON.parse(read(path.join(base, "doctor-call.json"))).env;
    const account = os.userInfo().username;
    expect(received.USER).toBe(account);
    expect(received.LOGNAME).toBe(account);
  });

  it("maps temporary-file creation failure to the sole doctor failure line", () => {
    fake("doctor_mktemp", 'echo "private mktemp diagnostic" >&2; exit 1');
    const r = command("doctor"); result(r, "DOCTOR_FAIL", 20);
    expect(r.stdout).toBe("@@board step=doctor status=fail code=DOCTOR_FAIL\n");
    expect(fs.readdirSync(state).filter(f=>f.startsWith(".doctor."))).toEqual([]);
  });
  it("suppresses cleanup diagnostics, fails doctor, and retries cleanup in its exit trap", () => {
    fake("doctor_rm", `if [ ! -e ${quote(path.join(base,"cleanup-failed"))} ]; then touch ${quote(path.join(base,"cleanup-failed"))}; echo 'private cleanup diagnostic'; echo 'private cleanup diagnostic' >&2; exit 1; fi; exec /bin/rm "$@"`);
    const r = command("doctor"); result(r, "DOCTOR_FAIL", 20);
    expect(r.stdout).toBe("@@board step=doctor status=fail code=DOCTOR_FAIL\n");
    expect(fs.readdirSync(state).filter(f=>f.startsWith(".doctor."))).toEqual([]);
  });
  it("quotes hostile board and state paths through generation and launch", () => {
    const suffix = " $(touch X) `touch X` 'quoted'";
    const oldRoot = root, oldState = state, oldNode = node;
    root += suffix; state += suffix; node = node.replace(oldState, state);
    fs.renameSync(oldRoot, root); fs.renameSync(oldState, state);
    env.HOME = state; env.CAMPAIGN_BOARD_STATE_DIR = state;
    expect(oldNode).not.toBe(node);
    result(command("launcher"), "LAUNCHER_OK");
    expect(spawnSync("/bin/bash", ["-n", launcher()]).status).toBe(0);
    const r = launch(); expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const dir of [repo, root, state, base]) expect(fs.existsSync(path.join(dir,"X"))).toBe(false);
    expect(read(path.join(base,"open.args"))).toBe("http://127.0.0.1:4310\n");
  });

  it("runs configure with pinned Node, private answers and a clean CA environment", () => {
    result(configure(), "CONFIGURE_OK");
    const call = JSON.parse(read(path.join(base, "configure-call.json")));
    expect(call.args).toEqual([path.join(root, "scripts/configure-client.mjs"), "--answers", path.join(state, "answers.json")]);
    expect(call.cwd).toBe(root);
    expect(call.env.HOME).toBe(state); expect(call.env.PATH.split(":")[0]).toBe(path.dirname(node));
    for (const key of ["NODE_OPTIONS", "ANTHROPIC_API_KEY", "npm_config_registry", "TEST_KEEP"]) expect(call.env[key]).toBeUndefined();
    expect(call.env.npm_config_cafile).toBe(path.join(base, "ca.pem"));
    expect(call.env.npm_config_ignore_scripts).toBe("true");
    // npm refuses using the same /dev/null file as both user and global config.
    const npm = spawnSync("npm", ["--version"], {env:{...call.env,PATH:`${path.dirname(process.execPath)}:${call.env.PATH}`},encoding:"utf8"});
    expect(npm.stdout, npm.stderr).toMatch(/^\d+\.\d+\.\d+/);
    expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
    const text = read(path.join(root, ".env.local"));
    expect(text).toContain("KEEP=original\n"); expect(text.match(/^CAMPAIGN_COUNCIL_CLAUDE_BIN=/gm)).toHaveLength(1);
    result(configure(), "CONFIGURE_PRESENT"); expect(read(path.join(root, ".env.local"))).toBe(text);
  });
  it.each([["CONFIGURE_MANY", 10], ["CONFIGURE_ANSWERS_INVALID", 20]])("keeps answers and maps %s", (code, rc) => {
    write(path.join(base, "configure-code"), String(code)); const r = configure(); result(r, String(code), Number(rc));
    expect(r.stdout).not.toContain("buyer@example.com"); expect(fs.existsSync(path.join(state, "answers.json"))).toBe(true);
  });
  it("rejects an invalid saved Claude path before configuring", () => {
    write(path.join(state, "env"), "export CAMPAIGN_COUNCIL_CLAUDE_BIN=relative\n");
    result(configure(), "CONFIGURE_FAILED", 20); expect(fs.existsSync(path.join(base, "configure-call.json"))).toBe(false);
  });
  it("refuses a symlink environment without changing its target after configure success", () => {
    const target = path.join(base, "untouched"); write(target, "KEEP=original\n");
    fs.unlinkSync(path.join(root, ".env.local")); fs.symlinkSync(target, path.join(root, ".env.local"));
    result(configure(), "CONFIGURE_FAILED", 20);
    expect(read(target)).toBe("KEEP=original\n"); expect(fs.existsSync(path.join(state, "answers.json"))).toBe(false);
  });
  it("deduplicates the Claude setting and preserves other environment lines", () => {
    write(path.join(root, ".env.local"), "KEEP=original\nCAMPAIGN_COUNCIL_CLAUDE_BIN=old\nCAMPAIGN_COUNCIL_CLAUDE_BIN=older\n");
    result(configure(), "CONFIGURE_OK");
    expect(read(path.join(root, ".env.local")).match(/^CAMPAIGN_COUNCIL_CLAUDE_BIN=/gm)).toHaveLength(1);
  });
  it("prints only doctor result codes and catalog notes with safe failing ids", () => {
    write(path.join(base, "doctor-json"), JSON.stringify({schema:1,ok:false,checks:[{id:"python-modules",status:"fail",summary:"buyer@example.com",action:"UNTRUSTED"},{id:"bad\n@@board evil",status:"fail"},{id:"node",status:"pass"}]}));
    const r = command("doctor"); result(r, "DOCTOR_FAIL", 20);
    expect(r.stdout).toContain("python-modules"); expect(r.stdout).not.toMatch(/buyer@|UNTRUSTED|evil|bad/);
    const call = JSON.parse(read(path.join(base, "doctor-call.json")));
    expect(call.args).toEqual([path.join(root, "scripts/doctor.mjs"), "--json"]);
    expect(call.env.PORT).toBe("4310"); expect(call.env.PREVIEW_PORT).toBe("4326"); expect(call.env.NODE_OPTIONS).toBeUndefined();
    expect(fs.existsSync(path.join(state, "install-state.json"))).toBe(false);
  });
  it("rejects malformed doctor output without forwarding any of it", () => {
    write(path.join(base, "doctor-json"), "not JSON buyer@example.com");
    const r = command("doctor"); result(r, "DOCTOR_FAIL", 20);
    expect(r.stdout).toBe("@@board step=doctor status=fail code=DOCTOR_FAIL\n");
  });
  it("explains Python sandbox failure using only the Hebrew catalog line", () => {
    write(path.join(base, "doctor-json"), JSON.stringify({ schema: 1, ok: false,
      checks: [{ id: "python-sandbox", status: "fail", summary: "private-canary", action: "UNTRUSTED" }] }));
    const r = command("doctor"); result(r, "DOCTOR_FAIL", 20);
    const catalog = JSON.parse(read(path.join(root, "install/messages-he.json")));
    expect(r.stdout).toContain(catalog["doctor.fail.python_sandbox"]);
    expect(r.stdout).not.toMatch(/python-sandbox|private-canary|UNTRUSTED/);
  });
  it("does not print a Python repair catalog line for an inconclusive warning", () => {
    write(path.join(base, "doctor-json"), JSON.stringify({ schema: 1, ok: true,
      checks: [{ id: "python-sandbox", status: "warn", summary: "Sandbox could not start", action: "Use the board terminal" }] }));
    const r = command("doctor"); result(r, "DOCTOR_OK");
    const catalog = JSON.parse(read(path.join(root, "install/messages-he.json")));
    expect(r.stdout).not.toContain(catalog["doctor.fail.python_sandbox"]);
    expect(r.stdout).not.toMatch(/python-sandbox|Sandbox could not start|Use the board terminal/);
  });
  it("bounds a hung doctor and removes its temporary output", () => {
    const script = path.join(root, "install/mac/finish.sh");
    expect(read(script)).toContain("cb_mac_foreground_bound 90 cb_doctor_body");
    write(script, read(script).replace("cb_mac_foreground_bound 90 cb_doctor_body", "cb_mac_foreground_bound 1 cb_doctor_body"));
    fs.writeFileSync(node, read(node).replace("fs.writeFileSync(base + '/doctor-call.json'", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); fs.writeFileSync(base + '/doctor-call.json'"));
    const started = Date.now(); result(command("doctor"), "DOCTOR_FAIL", 20);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fs.readdirSync(state).filter(f => f.startsWith(".doctor."))).toEqual([]);
  });
  it("creates a deterministic, valid launcher and records completion atomically", () => {
    result(command("launcher"), "LAUNCHER_OK"); const content = read(launcher());
    expect(fs.statSync(launcher()).mode & 0o777).toBe(0o700);
    expect(read(path.join(state,'launchers.sha256'))).toContain(createHash('sha256').update(content).digest('hex')+'  desktop');
    expect(spawnSync("/bin/bash", ["-n", launcher()]).status).toBe(0);
    result(command("launcher"), "LAUNCHER_OK"); expect(read(launcher())).toBe(content);
    const oldMarker = path.join(base, "previous-state");
    fs.linkSync(path.join(state, "install-state.json"), oldMarker);
    result(command("doctor"), "DOCTOR_OK");
    const marker = path.join(state, "install-state.json"), data = JSON.parse(read(marker));
    expect(fs.statSync(marker).ino).not.toBe(fs.statSync(oldMarker).ino);
    expect(JSON.parse(read(oldMarker)).completedSteps.map((s: {step: string}) => s.step)).toEqual(["launcher"]);
    expect(data.boardRoot).toBe(root); expect(data.releaseCommit).toBe("unknown");
    expect(data.completedSteps.map((s: {step: string}) => s.step)).toEqual(["launcher", "doctor"]);
    for (const step of data.completedSteps) expect(step.completedAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(state).filter(f => f.startsWith(".install-state."))).toEqual([]);
    expect(fs.readdirSync(path.join(state, "Desktop"))).toEqual([path.basename(launcher())]);
    expect(content).not.toMatch(/\bsudo\b|\bnpx\b|npm install -g/);
    const lines = content.split("\n"), body = read(path.join(root, "install/mac/launcher.template.sh"));
    expect(lines.slice(9).join("\n")).toBe(body);
  });
  it("records only a matching successful worker result and preserves the completion time", () => {
    const attempt = "a".repeat(32);
    write(path.join(state, "phases/configure.current"), attempt + "\n");
    write(path.join(state, `phases/configure.${attempt}.identity.json`), JSON.stringify({boardRoot:root,releaseCommit:"unknown"}));
    const phase = {attempt, status:"ok", exitCode:0, startedAt:"2026-01-01T00:00:00Z", endedAt:"2026-01-01T00:01:00Z", last:`@@board step=configure status=skip code=CONFIGURE_OK attempt=${attempt}`};
    write(path.join(state, "phases/configure.json"), JSON.stringify(phase, null, 2) + "\n");
    result(command("status", "configure"), "CONFIGURE_OK");
    const marker = path.join(state, "install-state.json"), first = read(marker);
    result(command("wait", "configure"), "CONFIGURE_OK"); expect(read(marker)).toBe(first);
    expect(JSON.parse(first).completedSteps).toHaveLength(1);
    write(path.join(state, "phases/doctor.current"), "b".repeat(32) + "\n");
    write(path.join(state, "phases/doctor.json"), JSON.stringify({...phase, last:phase.last.replaceAll("configure", "doctor")}, null, 2) + "\n");
    const r = spawnSync("/bin/bash", ["-c", `source "$1/install/lib/protocol.sh"; source "$1/install/lib/install-state.sh"; cb_board_root=$1; cb_install_record_stored doctor`, "test", root], {env, encoding:"utf8"});
    expect(r.status).toBe(0); expect(read(marker)).toBe(first);
  });
  it("uses the checkout commit and refuses an unsafe state destination", () => {
    expect(spawnSync("/usr/bin/git", ["init", "-q", root]).status).toBe(0);
    expect(spawnSync("/usr/bin/git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "fixture"]).status).toBe(0);
    const commit = spawnSync("/usr/bin/git", ["-C", root, "rev-parse", "HEAD"], {encoding:"utf8"}).stdout.trim();
    result(command("doctor"), "DOCTOR_OK");
    const marker = path.join(state, "install-state.json"); expect(JSON.parse(read(marker)).releaseCommit).toBe(commit);
    fs.unlinkSync(marker); const target = path.join(base, "untouched"); write(target, "private"); fs.symlinkSync(target, marker);
    result(command("doctor"), "PROTOCOL_ERROR", 20); expect(read(target)).toBe("private");
  });
  it("does not attribute a real checkout's stored success to another checkout or commit", () => {
    const git = (...args: string[]) => {
      const r = spawnSync("/usr/bin/git", ["-C", root, ...args], {encoding:"utf8"});
      expect(r.status, r.stderr).toBe(0); return r.stdout.trim();
    };
    const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "fixture");
    git("init", "-q"); commit();
    const attempt = "c".repeat(32);
    write(path.join(state, "phases/configure.current"), attempt + "\n");
    write(path.join(state, "phases/configure.json"), JSON.stringify({attempt,status:"ok",exitCode:0,startedAt:"2026-01-01T00:00:00Z",endedAt:"2026-01-01T00:01:00Z",last:`@@board step=configure status=ok code=CONFIGURE_OK attempt=${attempt}`},null,2) + "\n");
    const captured = spawnSync("/bin/bash", ["-c", 'source "$1/install/lib/protocol.sh"; source "$1/install/lib/install-state.sh"; cb_board_root=$1; cb_install_attempt_identity configure "$2"', "test", root, attempt], {env,encoding:"utf8"});
    expect(captured.status, captured.stderr).toBe(0);
    result(command("status", "configure"), "CONFIGURE_OK");
    const marker = path.join(state, "install-state.json");
    expect(JSON.parse(read(marker)).releaseCommit).toBe(git("rev-parse", "HEAD"));
    fs.unlinkSync(marker);
    const firstRoot = root;
    root = path.join(base, "checkout-b"); fs.cpSync(firstRoot, root, {recursive:true});
    result(command("status", "configure"), "CONFIGURE_OK"); expect(fs.existsSync(marker)).toBe(false);
    root = firstRoot; const originalCommit = git("rev-parse", "HEAD"); commit();
    expect(git("rev-parse", "HEAD")).not.toBe(originalCommit);
    result(command("status", "configure"), "CONFIGURE_OK"); expect(fs.existsSync(marker)).toBe(false);
  });
  it("runs with port fallback, preserves the caller environment, and opens the chosen URL", () => {
    env.NEXT_TELEMETRY_DISABLED = "0";
    write(path.join(base, "port-busy"), ""); result(command("launcher"), "LAUNCHER_OK");
    const r = launch(); expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(path.join(base, "next.args"))).toBe("dev\n-H\n127.0.0.1\n--port\n4311\n");
    expect(read(path.join(base, "next.telemetry"))).toBe("1");
    expect(read(path.join(base, "open.args"))).toBe("http://127.0.0.1:4311\n");
    expect(read(path.join(base, "caffeinate.args"))).toMatch(/^-i\n-w\n\d+\n$/);
    expect(read(path.join(base, "next.env"))).toContain(`kept\n${path.dirname(node)}:${base}:`);
    expect(read(path.join(base, "curl.args"))).toContain("--max-time\n");
  });
  it("stops before Next if the doctor fails", () => {
    result(command("launcher"), "LAUNCHER_OK"); write(path.join(base, "doctor-json"), '{"schema":1,"ok":false,"checks":[]}');
    expect(launch().status).toBe(20); expect(fs.existsSync(path.join(base, "next.args"))).toBe(false);
  });
  it("prints the catalog timeout message without opening the browser", () => {
    result(command("launcher"), "LAUNCHER_OK"); write(path.join(base, "http-fail"), "");
    const r = launch(); expect(r.status).toBe(20);
    expect(r.stdout).toContain(JSON.parse(read(path.join(root, "install/messages-he.json")))["launcher.timeout"]);
    expect(fs.existsSync(path.join(base, "open.args"))).toBe(false);
  });
  it("falls back to home and first-start hands the exact path to open", () => {
    fs.chmodSync(path.join(state, "Desktop"), 0o500);
    result(command("launcher"), "LAUNCHER_HOME"); expect(fs.existsSync(launcher(true))).toBe(true);
    result(command("first-start"), "FIRST_START_OK"); expect(read(path.join(base, "open.args"))).toBe("-a\nTerminal\n" + launcher(true) + "\n");
    write(path.join(base, "open-fail"), ""); result(command("first-start"), "FIRST_START_MANUAL", 10);
  });
});
