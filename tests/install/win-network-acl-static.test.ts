import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The hosted Windows runners execute as an elevated administrator, so a
// regression that needs SeRestorePrivilege or SeSecurityPrivilege would still
// pass there while every standard (non-elevated) buyer fails the second network
// run with PrivilegeNotHeldException (real bug, beta A2 run 46528507519).
// These checks run on every OS. They fail safe: an equivalent rewrite of the
// pinned lines must update this file on purpose.

const source = await fs.readFile("install/windows/lib/network.ps1", "utf8");
const libDir = "install/windows/lib";
const libraries = await Promise.all(
  (await fs.readdir(libDir)).filter(file => file.endsWith(".ps1"))
    .map(async file => ({ file, text: await fs.readFile(path.join(libDir, file), "utf8") })),
);

const windowsScripts = await Promise.all(
  (await fs.readdir("install/windows", { recursive: true })).filter(file => file.endsWith(".ps1"))
    .map(async file => ({ file: file.split(path.sep).join("/"), text: await fs.readFile(path.join("install/windows", file), "utf8") })),
);

// Remove line comments the way PowerShell reads them: a '#' outside quotes
// that starts a token. Quoted text is kept verbatim (a '#' inside a string is
// not a comment). Block comments are refused outright below, so they need no
// handling here.
function stripComments(text: string): string {
  // Quote state persists across lines (PowerShell strings may span lines).
  let out = "", quote = "", skipping = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (skipping) {
      if (ch === "\n") { skipping = false; out += ch; }
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === "`" && quote === '"') { out += text[++i] ?? ""; continue; }
      if (ch === quote) {
        if (text[i + 1] === quote) { out += text[++i]; continue; }
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === "#" && (i === 0 || /[\s;{}(),|]/.test(text[i - 1]))) { skipping = true; continue; }
    out += ch;
  }
  return out;
}

// One logical command per line: a backtick at the end of a line continues it.
const joinContinuations = (text: string) => text.replace(/`[ \t]*\r?\n/g, " ");

// Collapse insignificant whitespace so harmless formatting does not fail.
const squash = (text: string) => text.replace(/\s+/g, " ");

function body(text: string, name: string): string {
  const start = text.indexOf(`function ${name} {`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const next = text.indexOf("\nfunction ", start + 1);
  return text.slice(start, next < 0 ? text.length : next);
}

// Anything that submits or rewrites the SACL, replaces a whole descriptor, or
// writes ACLs/ownership outside the reviewed .NET call. Case-insensitive, like
// PowerShell member and command lookup.
const SACL_OR_DESCRIPTOR = /Audit|SetSecurityDescriptor(?:Sddl|Binary)Form|AccessControlSections\]::All|\bGet-Acl\b|\bSet-Acl\b|GetAccessControl\s*\(/i;
const NATIVE_ACL_WRITERS = /\bicacls\b|\btakeown\b|\bcacls\b|SetNamedSecurityInfo|SetFileSecurity|SetSecurityInfo|SetKernelObjectSecurity|\bSet-NTFS/i;

describe("Windows library files keep PowerShell comments simple enough to scan", () => {
  it.each(libraries.map(l => [l.file, l.text]))("%s has no block comments", (_file, text) => {
    expect(text).not.toMatch(/<#|#>/);
  });
});

describe("Set-NetworkPrivateFile works for a standard (non-elevated) owner", () => {
  const fn = stripComments(body(source, "Set-NetworkPrivateFile"));
  const flat = squash(fn);

  it("never submits the SACL, a whole descriptor or an unchanged owner", () => {
    expect(fn).not.toMatch(SACL_OR_DESCRIPTOR);
    expect(fn).not.toMatch(NATIVE_ACL_WRITERS);
  });

  it("reads only the owner section of the existing file", () => {
    expect([...flat.matchAll(/FileSecurity\b/gi)]).toHaveLength(2);
    expect(flat).toContain("$ownerAcl = New-Object Security.AccessControl.FileSecurity $Path, ([Security.AccessControl.AccessControlSections]::Owner)");
    expect(flat).not.toMatch(/::new\s*\(/i);
  });

  it("builds the written descriptor from an empty FileSecurity", () => {
    expect(flat).toContain("$acl = New-Object Security.AccessControl.FileSecurity if (!$owner.Equals($sid)) { $acl.SetOwner($sid) }");
  });

  it("sets the owner only when it differs, and refuses a foreign owner of an existing file first", () => {
    const setOwner = [...flat.matchAll(/[^;{}]*\.SetOwner\s*\([^)]*\)[^;{}]*/gi)].map(m => m[0].trim());
    expect(setOwner).toEqual(["$acl.SetOwner($sid)"]);
    expect(flat).toContain("if (!$owner.Equals($sid)) { $acl.SetOwner($sid) }");
    const refuse = flat.indexOf("if (!$owner.Equals($sid) -and !$NewFile) { throw 'ENTRY_STATE' }");
    expect(refuse).toBeGreaterThan(0);
    expect(refuse).toBeLessThan(flat.indexOf("$acl.SetOwner($sid)"));
  });

  it("writes through the file object only (no path-based ACL writers)", () => {
    const writes = [...flat.matchAll(/SetAccessControl\s*\(([^)]*)\)/gi)].map(m => m[1].trim());
    expect(writes).toEqual(["$file, $acl", "$acl"]);
    expect(flat).toContain("[IO.FileSystemAclExtensions]::SetAccessControl($file, $acl)");
    expect(flat).toContain("$file.SetAccessControl($acl)");
  });

  it("refuses directories and reparse points before touching the descriptor", () => {
    const guard = flat.indexOf("if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'ENTRY_STATE' }");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(flat.search(/FileSecurity/i));
  });
});

describe("no other Windows code path writes ACLs or bypasses the owner refusal", () => {
  it("has no here-strings in the pinned functions (they could hide or fake code from this scan)", () => {
    for (const name of ["Set-NetworkPrivateFile", "Write-NetworkPrivateBytes"]) {
      expect(body(source, name), name).not.toMatch(/@'|@"/);
    }
  });

  it.each(windowsScripts.filter(w => w.file !== "lib/network.ps1").map(w => [w.file, w.text]))(
    "%s uses no SACL, descriptor-form, path-based or native ACL writer", (_file, text) => {
      const code = stripComments(text);
      expect(code).not.toMatch(SACL_OR_DESCRIPTOR);
      expect(code).not.toMatch(NATIVE_ACL_WRITERS);
      expect(code).not.toMatch(/SetAccessControl\s*\(/i);
    });

  it("protects an existing destination only through Set-NetworkPrivateFile, before the replace", () => {
    const writer = squash(stripComments(body(source, "Write-NetworkPrivateBytes")));
    const protect = writer.indexOf("Set-NetworkPrivateFile $Path [IO.File]::Replace($temp, $Path, [NullString]::Value)");
    expect(protect).toBeGreaterThan(0);
  });

  it("keeps every ACL write in network.ps1 inside Set-NetworkPrivateFile", () => {
    const rest = stripComments(source.replace(body(source, "Set-NetworkPrivateFile"), ""));
    expect(rest).not.toMatch(/SetAccessControl\s*\(|SetOwner\s*\(|(?:File|Directory)Security\b/i);
    expect(rest).not.toMatch(SACL_OR_DESCRIPTOR);
    expect(rest).not.toMatch(NATIVE_ACL_WRITERS);
  });

  it("uses -NewFile only for the temp file it just created with CreateNew", () => {
    const callers = libraries.flatMap(({ file, text }) =>
      joinContinuations(stripComments(text)).split("\n").filter(line => /\s-N[a-z]*\b/i.test(line) && /Set-NetworkPrivateFile/i.test(line))
        .map(line => `${file}: ${line.trim()}`));
    expect(callers).toEqual(["network.ps1: Set-NetworkPrivateFile $temp -NewFile"]);
    const splatted = libraries.flatMap(({ file, text }) =>
      joinContinuations(stripComments(text)).split("\n").filter(line => /Set-NetworkPrivateFile[^\n]*@[A-Za-z_{]/i.test(line)).map(() => file));
    expect(splatted).toEqual([]);
    const writer = squash(stripComments(body(source, "Write-NetworkPrivateBytes")));
    const created = writer.indexOf("$stream = [IO.File]::Open($temp, [IO.FileMode]::CreateNew,");
    expect(created).toBeGreaterThan(0);
    expect(created).toBeLessThan(writer.indexOf("Set-NetworkPrivateFile $temp -NewFile"));
  });
});

describe("the comment stripper", () => {
  it("keeps code after a quoted '#' and drops real comments", () => {
    expect(stripComments("$tag = '#'; Set-Acl x")).toBe("$tag = '#'; Set-Acl x");
    expect(stripComments('$t = "a#b"; Set-Acl x # note')).toBe('$t = "a#b"; Set-Acl x ');
    expect(stripComments("# Set-Acl x")).toBe("");
    expect(stripComments("$a = 'it''s # fine'; Set-Acl x")).toBe("$a = 'it''s # fine'; Set-Acl x");
    expect(stripComments("$t = 'a\n#'; $acl.SetOwner($sid)")).toBe("$t = 'a\n#'; $acl.SetOwner($sid)");
    expect(stripComments("if ($x) {# hidden\n}")).toBe("if ($x) {\n}");
    expect(joinContinuations("Set-NetworkPrivateFile $p `\n    -NewFile")).toBe("Set-NetworkPrivateFile $p      -NewFile");
  });
});
