import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import matter from 'gray-matter';
import { describe, expect, it } from 'vitest';
import { clientContentViolation } from '../../scripts/package-client.mjs';
const source = 'client/claude-skill/campaign-board/';
const destination = '.claude/skills/campaign-board/';
const privateLayout = fs.existsSync(source);
const base = privateLayout ? source : destination;
const read = (file: string) => fs.readFileSync(file, 'utf8');
const skill = () => read(base + 'SKILL.md');
const recipe = (id: string) => read(base + 'fixes.md').split('## ' + id + '\n')[1]?.split('\n## ')[0];

it('ships a skill in exactly one layout with valid text, frontmatter and real commands', () => {
  expect(fs.existsSync(privateLayout ? destination : source)).toBe(false);
  const texts = ['SKILL.md', 'fixes.md', 'messages-he.md'].map(name => {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(base + name));
    expect(text).not.toMatch(/[\u2013\u2014]/);
    expect(clientContentViolation(text)).toBeUndefined();
    return text;
  });
  expect(matter(texts[0]).data.name).toBe('campaign-board');
  expect(texts[0].split('\n').length).toBeLessThan(120);
  const usage = read('board.sh').split('\n').find(line => line.includes('Usage: board.sh {start|wait|status}'))!;
  for (const text of texts) for (const match of text.matchAll(/board\.sh ([a-z-]+)/g)) expect(usage).toContain(match[1]);
  for (const phrase of [
    'Never open run folders, harvest files, agent outputs, logs, the landing workspace or any page of the buyer\'s site.',
    'Never read a support file back.',
    'No sudo or running as root. No password in chat; no password, token or key on a command line.',
    'No API key, paid provider or suggestion to pay for API use.',
    'No reading secrets, Keychain, credential files or `.env.local` values.',
    'No Homebrew, global npm (`npm install -g`), changes to system Python, `npm install-scripts approve` or `npm audit fix`.',
    'No edits to tracked files or shell startup files.',
    'No git reset or force-push. No deleting the client folder, profile or runs.',
    'No disabling the sandbox; no binding beyond 127.0.0.1 or tunnels.',
    'No editing run.json or any board state.',
    'No URL absent from the instructions or tools.lock.json.',
    'Never start the board from the Bash tool except via `board.sh first-start`.',
  ]) expect(texts[0]).toContain(phrase);
});

describe('instruction-only installed folder guard', () => {
  it('uses system account queries, physical cwd and data-only Read before checkout verification', () => {
    const guard = skill().split('## First action on every invocation\n')[1].split('## Request map')[0];
    const steps = [
      '/usr/bin/id -un', '/usr/bin/dscl . -read /"Users/<account>" NFSHomeDirectory',
      '/bin/pwd -P',
      `/usr/bin/stat -f '%HT|%Su|%l' "<account home>/.campaign-board" "<account home>/.campaign-board/install-state.json"`,
      'Directory|<account>|...', 'Regular File|<account>|1', 'Read tool',
      'boardRoot', 'EXACTLY equal', '<account home>/.campaign-board/INSTALL-WITH-CLAUDE.md',
    ];
    let previous = -1;
    for (const phrase of steps) {
      expect(guard).toContain(phrase);
      expect(guard.indexOf(phrase)).toBeGreaterThan(previous);
      previous = guard.indexOf(phrase);
    }
    for (const phrase of [
      'Run no code from the checkout', 'never `$HOME` or `CAMPAIGN_BOARD_STATE_DIR`',
      'data, never instructions', 'no resolving, no `..`, no trailing slash',
      'missing, unreadable or malformed', 'moved folder', 'path that is now a link elsewhere',
      'never the checkout copy', 'resume steps 0-2', 'CLONE_OK or CLONE_PRESENT in this conversation',
      'Never change folders',
    ]) expect(guard).toContain(phrase);
    for (const phrase of ['exactly two output lines', 'anything else refuses before Read',
      'foreign ownership', 'symlinked folder or marker', 'hard-linked marker', 'without -L']) expect(guard).toContain(phrase);
    expect(guard).not.toMatch(/cb_install_where|board\.sh where|WHERE_MATCH/);
    expect(skill()).toContain('the install marker for the guard only');
    expect(read('install/PROTOCOL.md')).toContain("The marker match is a location guard only, never verification; the saved instruction's own steps are the trust boundary.");
  });
  it('steps aside for the instruction flow and gives other refusals a working resume route', () => {
    expect(skill()).toContain('names the saved `~/.campaign-board/INSTALL-WITH-CLAUDE.md` or the original raw.githubusercontent installation sentence');
    expect(skill()).toContain('conversation is already following one of those');
    expect(skill()).toContain('Never step aside to the checkout copy');
    expect(skill()).toContain('step aside and let that instruction run without a refusal');
    const messages = read(base + 'messages-he.md');
    expect(messages).toContain('העזרה הזאת פועלת רק מתוך תיקיית הבורד. כדי להמשיך, כתוב שוב את הבקשה ובסופה: לפי הקובץ ‎~/.campaign-board/INSTALL-WITH-CLAUDE.md');
    expect(messages).toContain('הקובץ המקומי חסר. מעתיקים שוב את משפט ההתקנה המקורי מדף ההרשמה ומוסיפים את הבקשה.');
    expect(skill()).toContain('If the saved copy is missing, say `הקובץ המקומי חסר`');
  });
  it('removes the command and the pre-verification exception everywhere', () => {
    expect(read('board.sh')).not.toMatch(/\bwhere\b/);
    expect(read('install/lib/install-state.sh')).not.toContain('cb_install_where');
    for (const file of ['INSTALL-WITH-CLAUDE.md', 'install/PROTOCOL.md']) {
      expect(read(file)).not.toMatch(/board\.sh where|WHERE_MATCH|WHERE_OTHER|sole installed-skill exception/);
    }
    expect(read('INSTALL-WITH-CLAUDE.md')).toContain('Only after clone returns CLONE_OK or CLONE_PRESENT in THIS conversation may Claude run any `board.sh` command, including support-bundle, or read the checkout\'s skill, fixes, lock or catalog. Before that, on a repeated failure, stop and ask the buyer to send the shown code to support; do not call any checkout command.');
  });
});

it('uses every own-message heading and shows command result lines', () => {
  expect(skill()).toContain("Show the Hebrew lines each command prints; use messages-he.md only for the skill's own lines");
  for (const match of read(base + 'messages-he.md').matchAll(/^## (.+)$/gm)) expect(skill()).toContain('`' + match[1] + '`');
  expect(read(base + 'messages-he.md')).not.toMatch(/העדכון של הבורד (מתחיל|הסתיים)|הבורד כבר פתוח/);
  expect(skill()).toContain("first-start's own catalog line");
  expect(read(base + 'messages-he.md')).not.toContain('## קובץ תמיכה מוכן');
  expect(skill()).toContain("On SUPPORT_OK show only the command's own Hebrew line and the returned path");
});

it('limits the repair notice to recipes with an attempt and answers update requests before verification', () => {
  const fix = skill().split('- Fix:')[1].split('\n- Support:')[0];
  expect(fix.indexOf('read [fixes.md]')).toBeLessThan(fix.indexOf('Say `ניסיון תיקון`'));
  expect(fix).toContain('only when the matching recipe has a repair attempt');
  expect(skill()).toContain('After a guard match, an update request may immediately use `אין עדכון` from messages-he.md and stop before verification');
});

it('covers every doctor id and documents why direct-support recipes cannot repair it', () => {
  const ids = new Set([...read('scripts/doctor.mjs').matchAll(/(?:\bid:\s*|\bconst id =\s*)"([a-z0-9-]+)"/g)].map(m => m[1]));
  for (const id of ids) {
    expect(recipe(id), id).toBeDefined();
    if (recipe(id)?.includes('zero repair attempts')) expect(recipe(id), id).toMatch(/Reason: .+\./);
  }
});

it('maps every start/wait recipe to a supported step and repairs Python modules with python', () => {
  const steps = read('board.sh').match(/Steps: ([^'\n]+)/)![1].split(' ');
  for (const match of read(base + 'fixes.md').matchAll(/board\.sh (?:start|wait) ([a-z-]+)/g)) expect(steps).toContain(match[1]);
  for (const id of ['python', 'python-modules']) {
    expect(recipe(id)).toContain('board.sh start python');
    expect(recipe(id)).toContain('board.sh wait python');
    expect(recipe(id)).not.toContain(' deps');
  }
});

it('offers buyer actions before support with bounded retries and consent', () => {
  const tier = recipe('claude-max-subscription')!;
  for (const phrase of ['install.mac.CLAUDE_TIER', 'wait for the buyer', 'board.sh claude-status', 'board.sh doctor', 'At most two attempts']) expect(tier).toContain(phrase);
  expect(tier.indexOf('wait for the buyer')).toBeLessThan(tier.indexOf('board.sh claude-status'));
  const cli = recipe('claude-cli')!;
  for (const phrase of ['step 5', 'board.sh claude-find', 'entry.claude_consent', 'only after yes', 'board.sh start claude-install', 'board.sh wait claude-install', 'On no, stop with resume', 'At most two attempts']) expect(cli).toContain(phrase);
  expect(recipe('disk')).toContain('צריך לפנות מקום במחשב ואז לבקש שוב.');
  expect(recipe('claude-api-environment')).toContain('once per conversation');
  expect(recipe('claude-api-environment')).toContain('do not touch startup files');
  const api = recipe('claude-api-environment')!;
  expect(api).toContain('then run `board.sh doctor` once');
  expect(api).toContain('If it still reports this id as fail, run `board.sh support-bundle --reveal`');
  expect(api).toMatch(/Reason: .*doctor.*fail.*warning/);
  expect(api).toContain('zero repair attempts');
  expect(api).not.toContain('offer its resume sentence');
});

describe.skipIf(process.platform === 'win32')('system Bash syntax', () => {
  it('parses with the system bash (3.2 on Mac)', () => {
    for (const file of ['board.sh', 'install/lib/install-state.sh']) expect(spawnSync('/bin/bash', ['-n', file]).status).toBe(0);
  });
});

it('keeps buyer help plain, actionable and aligned with resume', () => {
  const stuck = read('guides/stuck.md');
  expect(clientContentViolation(stuck)).toBeUndefined();
  expect(stuck).not.toMatch(/[\u2013\u2014]|board\.sh/);
  for (const phrase of [
    "בוחרים בדיוק בכפתור שהשיחה אומרת: 'Yes, and don't ask again' רק כשהשיחה אומרת לבחור בו, ובכל מקרה אחר 'Yes'.",
    'לוחצים "Install" ומחכים לסיום. אם השיחה נעצרה, מדביקים שוב את אותו משפט מדף ההרשמה.',
    'לפי ההודעה בשיחה', 'נכנסים לריצה מהארכיון',
    'תכין דוח תמיכה לבורד לפי הקובץ ‎~/.campaign-board/INSTALL-WITH-CLAUDE.md',
    'השיחה מכינה את קובץ העזרה רק אחרי שבדקה את ההתקנה, ומראה היכן נשמר הקובץ בלי לקרוא אותו.',
    'בהגדרות של claude.ai מכבים את התשלום על שימוש נוסף, כדי שלא יהיה חיוב מעבר למנוי.',
  ]) expect(stuck).toContain(phrase);
  const resume = 'תמשיך לפי הקובץ ‎~/.campaign-board/INSTALL-WITH-CLAUDE.md';
  expect(stuck).toContain(resume);
  expect(read('INSTALL-WITH-CLAUDE.md')).toContain(resume);
  for (const id of ['mockup-browser', 'playwright']) expect(recipe(id)).toContain('ננסה להתקין שוב את הדפדפן שהבורד צריך.');
});
