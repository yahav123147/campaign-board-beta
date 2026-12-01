import fs from 'node:fs/promises';
import { expect, it } from 'vitest';

// The Windows installer refuses a standard account (need-user/ADMIN_REQUIRED):
// typing another administrator's password at a prompt is not supported. The
// free check must tell a standard user exactly that, in the same words as the
// Windows install lesson (lines on the requirement and on the fix), and never promise that an admin password is enough.
const decode = (source: string, key: string) => {
  const match = source.match(new RegExp(`\\$Messages\\['${key.replaceAll('.', '\\.')}'\\] = \\[Text\\.Encoding\\]::UTF8\\.GetString\\(\\[Convert\\]::FromBase64String\\('([A-Za-z0-9+/=]+)'\\)\\)`));
  expect(match, key).not.toBeNull();
  return Buffer.from(match![1], 'base64').toString('utf8');
};

it('the Windows check tells a standard user to sign in as an administrator', async () => {
  const messages = JSON.parse(await fs.readFile('install/messages-he.json', 'utf8')) as Record<string, string>;
  const warn = messages['win.admin.warn'];
  expect(warn).toContain('המשתמש שלך הוא לא מנהל המחשב');
  // Qualified: a standard user whose Ubuntu-24.04 is already ready gets
  // WSL_PRESENT before the administrator check (install/windows/board.ps1).
  expect(warn).toContain('בדרך כלל');
  expect(warn).toContain('להיכנס לווינדוס עם משתמש שהוא מנהל המחשב');
  expect(warn).toContain('להפוך את המשתמש שלך למנהל ואז להפעיל מחדש את המחשב');
  expect(warn).toContain('סיסמה של מנהל אחר לא מספיקה');
  expect(warn).not.toContain('תצטרך את הסיסמה של מנהל המחשב');
  expect(warn).not.toMatch(/[\u2013\u2014]/);
  expect(messages.ADMIN_REQUIRED).toContain('משתמש מנהל');

  const built = await fs.readFile('install/check/check-windows.ps1', 'utf8');
  expect(decode(built, 'win.admin.warn')).toBe(warn);
});
