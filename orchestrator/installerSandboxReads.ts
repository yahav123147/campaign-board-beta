import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function strictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function literalPath(target: string): boolean {
  return !/[*?\[\]{}]/.test(target);
}

/** Check home itself and every component below it, without following links. */
function noSymlinks(home: string, target: string): boolean {
  if (target !== home && !strictlyInside(home, target)) return false;
  let current = home;
  if (fs.lstatSync(current).isSymbolicLink()) return false;
  for (const component of path.relative(home, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink()) return false;
  }
  return true;
}

/** Only installer-owned paths may reopen reads beneath denied home. */
export function installerSandboxReads(pythonRoot?: string): string[] {
  // Canonicalize home itself (macOS may alias its parent), but never canonicalize
  // an allowed prefix: a symlink there must not authorize another home folder.
  let home: string;
  try { home = fs.realpathSync(os.homedir()); } catch { return []; }
  // Allow OS aliases above home, but preserve every lexical component below it.
  const beneathRealHome = (target: string) => strictlyInside(os.homedir(), target)
    ? path.resolve(home, path.relative(os.homedir(), target)) : path.resolve(target);
  // Emit canonical paths after checking every ancestor so the sandbox compiler
  // has no links to expand (apart from the explicitly checked uv alias below).
  // A swap after these checks requires a writer outside the stage-5 sandbox
  // with the user's own rights, which already has these reads: stage 5 cannot
  // write under ~/.campaign-board.
  const reads: string[] = [];
  if (pythonRoot && path.isAbsolute(pythonRoot)) {
    try {
      const config = fs.readFileSync(path.join(pythonRoot, "pyvenv.cfg"), "utf8");
      const homeLines = config.split(/\r?\n/).map(line => line.match(/^[ \t]*home[ \t]*=[ \t]*(.*?)[ \t]*$/i)).filter(match => match !== null);
      const configuredHome = homeLines.length === 1 ? homeLines[0][1] : undefined;
      if (configuredHome && path.isAbsolute(configuredHome)) {
        const bin = fs.realpathSync(configuredHome);
        const install = path.dirname(bin);
        const roots = [path.join(home, ".campaign-board/tools/python"), path.join(home, ".local/share/uv/python")];
        const lexicalBin = beneathRealHome(configuredHome);
        const lexicalInstall = path.dirname(lexicalBin);
        const canonicalAllowed = literalPath(install) && roots.some(root => strictlyInside(root, install))
          && fs.statSync(bin).isDirectory() && noSymlinks(home, bin);
        if (canonicalAllowed) {
          if (noSymlinks(home, lexicalBin)) {
            reads.push(install);
          } else if (literalPath(lexicalInstall) && roots.some(root => strictlyInside(root, lexicalInstall))
            && noSymlinks(home, path.dirname(lexicalInstall))
            && fs.lstatSync(lexicalInstall).isSymbolicLink()
            && fs.realpathSync(lexicalInstall) === install
            && !fs.lstatSync(lexicalBin).isSymbolicLink()) {
            // uv's minor-version link is needed by the venv's interpreter chain.
            reads.push(install, lexicalInstall);
          }
        }
      }
    } catch { /* Missing or invalid venv metadata grants no additional reads. */ }
  }
  const caRoot = path.join(home, ".campaign-board/ca");
  for (const configured of [process.env.SSL_CERT_FILE, process.env.NODE_EXTRA_CA_CERTS]) {
    if (!configured || !path.isAbsolute(configured)) continue;
    try {
      const file = fs.realpathSync(configured);
      if (literalPath(file) && strictlyInside(caRoot, file) && fs.statSync(file).isFile()
        && noSymlinks(home, file) && noSymlinks(home, path.dirname(beneathRealHome(configured)))) reads.push(file);
    } catch { /* System roots need no exception; missing files grant nothing. */ }
  }
  return [...new Set(reads)];
}
