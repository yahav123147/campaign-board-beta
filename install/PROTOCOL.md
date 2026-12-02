# Shared step protocol

This contract applies to every platform. The sourced `lib/protocol.sh` implements
the Mac and Linux primitives in Bash 3.2. Platform launchers implement `start`;
they are separate packages. All steps MUST be idempotent.

## Progress and exit codes

The only machine progress line is:

```text
@@board step=<step> status=<start|ok|skip|need-user|fail|running|lost> code=<CODE>[ attempt=<id>]
```

`step` MUST match `^[a-z0-9][a-z0-9-]{0,39}$`, `code` MUST match
`^[A-Z][A-Z0-9_]{0,39}$`, and `attempt` MUST be 32 lowercase hexadecimal digits
from 16 random bytes. Fields MUST appear in this order, with single spaces and
no other text. Hebrew text MUST come from `install/messages-he.json`, selected
by code, and MUST be printed on its own line before the machine line.

Every entry command MUST return 0 for done (`ok` or `skip`), 10 for user action,
or 20 for failure. Only `start`, `wait`, and Linux `run` MAY return 30 for work still running;
the caller MUST poll the worker again (or retry Linux `run` after busy). Library validation or I/O errors return 2;
entry commands MUST translate those errors to a failure line and exit 20.
Library functions return to their caller except the documented worker signal
path: `cb_run_attempt` re-raises to its real PID and exits with 128 plus the
signal number if the restored caller trap returns. A duplicate or superseded
worker returns 30 without running the command.

## Persistent state

Mac and Linux MUST use the account database home plus `/.campaign-board`, with
`phases/` and `logs/` underneath. The shell home variable is not authoritative.
For tests and CI only, `CAMPAIGN_BOARD_STATE_DIR` MAY override this root with an
absolute path. An empty or relative override MUST be refused. Windows MUST use
the same names under `%LOCALAPPDATA%\CampaignBoard\`.
Overrides MUST also refuse control characters and any `..` path segment.
Mac account records MAY put the home path on the line after `NFSHomeDirectory:`.

`phases/<step>.json` MUST contain exactly these six keys, one per line:

| Key | Value |
| --- | --- |
| `attempt` | The attempt id |
| `status` | `running`, `ok`, `fail`, `need-user`, or `lost` |
| `exitCode` | Integer or `null` |
| `startedAt` | ISO 8601 UTC timestamp ending in `Z`, or `null` |
| `endedAt` | ISO 8601 UTC timestamp ending in `Z`, or `null` |
| `last` | Last valid progress line, or the empty string |

Status, current-attempt, and owner files MUST be written using a temporary file
in the destination folder followed by rename. `phases/<step>.current` MUST hold
the attempt id of the latest accepted `start`. A rejected duplicate start MUST
leave it unchanged.

`phases/<step>.notes` carries notices for one attempt. Its first line is the
32-character attempt id. Subsequent lines contain a message catalog key followed
by optional space-separated `name=value` fields. Steps call
`cb_note <message-key> [name=value ...]`; the worker supplies `CB_NOTE_STEP` and
`CB_NOTE_ATTEMPT`. Only keys in `messages-he.json` are accepted. Names match
`[A-Za-z][A-Za-z0-9_]{0,39}` and values match `[A-Za-z0-9_.:/+\-]{1,200}`.
Each name must fill a `{name}` placeholder in the catalog message, with no
missing or duplicate names. Notes never contain arbitrary prose or log output.

The helper checks the current attempt and writes mode 600 using a temporary
file and atomic rename. A mode 600 `<step>.notes.lock` serializes concurrent
note writers within the worker, which still holds the step lock. Notes are
limited to 128 records and 64 KiB. The message catalog has a separate 1 MiB
read cap. Rendering a foreground message does not look up the state home.
Old attempts cannot append; a new attempt's first notice replaces the old records.
The normal message helpers also record worker notices, including result messages, while foreground messages only print.
`wait` and `status` render current-attempt notes from the catalog, in order,
before their one machine line. Stale notes are ignored and never sourced as
shell. Readers recheck `.current` while reading. Running/timeout results include
notices cached during polling. Notice reads are budgeted inside the polling
deadline; timeout output prints only that cache without further reads. This lets
the caller see memory warnings and blocked-site names without reading logs.
If a result notice cannot be written or rendered, the result helper still prints
its machine line and then returns library code 2. The PROTOCOL_ERROR fallback
prints its machine line directly even when the catalog or note store is unusable.

`phases/<step>.lock` MUST be a regular file with mode 600, created if missing.
The worker MUST hold an exclusive kernel advisory lock on it using fd 9.
Mac and Linux use `/usr/bin/perl` with `Fcntl qw(:flock)` and fixed code and
arguments: the shell opens `exec 9>>"<lock file>"`; Perl opens fd 9 with
`open(my $f, ">&=", 9)` and takes blocking `LOCK_EX` with `alarm(2)`. This
short wait lets a probe or state writer finish; a timeout returns 30 without startup
writes. The worker retains the same open file description after Perl exits.
The command and its children inherit it. Closing the worker's descriptor MUST
NOT explicitly unlock the file: only closing the last inherited holder
releases the lock.

A held step lock MUST be treated as running, regardless of owner-file contents
or whether the worker PID still exists, including a state writer's temporary
reservation. A probe MUST independently
open the file, try `LOCK_EX|LOCK_NB`, and immediately close it. A missing file
is free. A probe MUST NOT create, truncate, unlink, or replace the lock file.
No operation may unlink or replace either kernel lock file.

`phases/<step>.mutex` MUST be a regular file with mode 600. It serializes
read-then-write state changes: start publication, lost marking, and terminal
publication. Every writer that changes who owns a step's state MUST also hold
the step lock throughout its write. Start, wait's lost marking, and commit's
startup failure use an independent fd 7 with non-blocking acquisition under
the mutex. They MUST close fd 7 on every return after acquisition. The kernel
releases the reservation if the writer dies. Workers retain fd 9 through their
startup and terminal writes.
The Bash library holds the mutex on fd 8; start and wait MUST bound the
Perl lock alarm by their remaining deadline. Terminal publication MUST retry
20-second mutex waits only on busy/timeout (30), while retaining the step
lock. Any other mutex error MUST return 2 immediately, clean up, and close the
worker's step lock descriptor so the worker can exit.
The mutex MUST NOT be held across the step command. Fds 7, 8, and 9 are
reserved; launchers MUST close inherited fd 8 when spawning workers. Entry
helpers MUST NOT be nested in a worker shell.

After taking the step lock and checking `.current`, the worker atomically
writes `phases/<step>.owner` with these process identity lines:

```text
attempt=<id>
pid=<positive integer>
started=<process start time string>
```

The Mac launchd worker adds `pgid=<positive integer>` as a fourth line in the
same atomic owner write, before the running marker. Its PID equals its process
group id. The `pgid` field is informational only. It never authorizes a signal,
determines kernel lock liveness, or changes the owner shape on other platforms.

The PID MUST be the worker's real PID: use `$BASHPID` when available, otherwise
`$(exec /bin/sh -c 'echo $PPID')`, including inside a Bash 3.2 subshell. Ownership
and signal re-raising MUST NOT use `$$`. If process identity cannot be read,
`started=unavailable` is permitted; this never affects lock liveness.

The informational `cb_proc_started` / `cb_alive` helpers use Linux identity
`start=<boot_id>:<start_ticks>`, with `/proc/sys/kernel/random/boot_id` and
field 22 of `/proc/<pid>/stat`, parsed after the last `)`. Mac uses trimmed
`LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p <pid>`. Identities are independent of
time zone. Existence is checked using the numeric EPERM errno, never parsed
error text; a zombie is dead. An existing process with unreadable identity
is conservatively alive for this informational helper only.
Server liveness re-checks an alive process with an unreadable start time for
two to three seconds (a `SECONDS` deadline of 3), with at most 20 sleeps of 0.1
seconds as a backstop, and checks liveness once more at the limit (a probe in
flight at the deadline may finish after it). A gone or zombie process, or a different start time, is not live. A process still alive
with an unreadable identity after the bound returns `PROTOCOL_ERROR`.
`CAMPAIGN_BOARD_PROC_ROOT` supplies a fake Linux proc tree only when
`CAMPAIGN_BOARD_TEST=1`; production MUST ignore it.

Windows uses the same lock and mutex filenames with
`[IO.File]::Open(..., FileShare.None)` held by the worker. State writers
(start's current publication, wait's lost marking, and commit's WORKER_START)
also open the step lock file exclusively without waiting and hold it through
their write. The worker retries acquisition for about two seconds. Lane W
implements the equivalent worker and child-lifetime protection.

## Start, recovery, and wait

On Mac, `start` for a step other than update first takes a nonblocking shared
reservation on `<state>/update-start.lock` using fd 3. If the updater holds
it exclusively, start prints `status=need-user code=UPDATE_BUSY`, returns 10
without an attempt, and leaves the current attempt and stored result unchanged.
The reservation lasts until startup acknowledges the worker's own phase lock.
An update worker takes the same reservation exclusively and nonblocking;
if a starter holds it, the new update attempt returns `need-user/UPDATE_BUSY`
with exit 10. Its phase lock remains separate, so a start reservation never
looks like a running update or causes an old update result to be reused.

Platform launchers MUST call `cb_start_prepare <step>` directly in their shell
(not through command substitution). Under the mutex it takes the step lock
non-blocking on fd 7. If busy, it MUST leave `.current` untouched, release the
mutex, print `status=running code=WORKER_RUNNING` for the current attempt when
readable and valid, and return 30 without starting a worker or changing status.
If free, it generates an attempt and atomically publishes `.current` while
holding both locks. An unreadable or invalid `.current` counts as absent and
MUST be overwritten. It closes fd 7 before returning 0 with `cb_start_step`
and `cb_start_attempt` set. An interrupted preparation leaves either the old
or new current and cannot hide a result from a worker holding the lock.
A delayed worker reads the new current after acquiring the step lock and MUST
return 30 if superseded. The launcher starts the worker, closes the inherited
mutex fd in that worker, and calls `cb_start_commit` in the original shell.

Commit retains the mutex while waiting for the exact attempt's `running`
status as its started marker, up to 20 seconds from preparation. On success
it releases the mutex, prints `status=start code=WORKER_STARTED`, and returns
0. Without a marker it takes the step lock non-blocking on fd 7 before
atomically writing and printing `fail code=WORKER_START`, then closes fd 7,
releases the mutex, and returns 20. If the step lock is busy, the worker did
start: commit MUST write nothing, release the mutex, print running, and return
30. Preparation's mutex acquisition is itself
bounded to 20 seconds; a timeout returns running/30. The test-only launcher in
`tests/install/fixtures/protocol-launcher.sh` uses a plain waited Bash child.
Actual launchd and Windows launchers remain separate packages.

There is no directory lock, removing claim, age-based recovery, PID-based
stale takeover, or handoff in the shared protocol. If the worker is killed
while a child still holds fd 9, the step remains running. Once all holders die
the kernel releases the lock automatically. The Mac launcher keeps
`AbandonProcessGroup=false` so launchd normally reaps the process group.
Mac recovery uses the recorded PID only to detect a gone worker, never as a
termination target. The kernel lock remains the liveness authority.

The Mac launcher reconciles old jobs under the state mutex before preparation.
If the lock is held and the matching owner records a gone worker PID, it lists
and boots out the unique old label with `launchctl bootout gui/<uid>/<label>`.
Only launchd terminates the job and its process group. Plists set
`AbandonProcessGroup=false` and `ExitTimeOut=10`, so launchd sends TERM and
allows 10 seconds before KILL. The launcher sends no numeric PID or PGID
signals, even after a liveness or identity check. Such checks are snapshots
and cannot prevent numeric identity reuse.

After bootout, recovery polls `cb_lock_probe` under the mutex for up to 15
seconds, within the start deadline. Once free, it reserves the step lock,
writes `lost` for the old attempt under both locks, and then prepares the new
attempt. The same lost publication applies when launchd has already reaped
the job and the initial lock reservation succeeds. Existing terminal results
are preserved. A lock that remains held returns `fail code=WORKER_STUCK`
without starting a replacement or changing the protected attempt's status.
An existing PID whose start time differs from `started=` follows the same
label bootout and lock-probe recovery. Unreadable identity never authorizes
recovery. Recovery always probes the lock at least once before WORKER_STUCK
and propagates I/O errors as 2.

Inherited fd 9 does not prove that the recorded group remains populated.
A descendant can use setsid to retain that descriptor in another session,
outside launchd's group reaping. It prevents replacement while the lock is
held: recovery returns WORKER_STUCK until a restart releases it. Claude shows
`worker.stuck` from `install/messages-he.json` for WORKER_STUCK: restart the
computer and paste the installation sentence again. The launcher never tries
numeric signals against the escaped descendant or the old group.

A missing or invalid owner never authorizes takeover of a held lock. An invalid
current with a held lock prevents all label bootouts. Cleanup reserves the step
lock while removing a current attempt's plist, so a delayed worker cannot start
during cleanup. Loaded labels are queried only with `launchctl list`. After
bootout, including a failure racing the worker's own unload, cleanup re-lists
the label and continues if absent. A still-loaded label retains its plist and
fails cleanup. Reconciliation sweeps only the current step's `.job.<step>.*`
temporary plists, created as `.job.<step>.XXXXXX`. Other steps' temporary files are preserved.

`board.sh status` takes an immediate read-only snapshot. A terminal snapshot
prints its stored last line and returns 0, 10 or 20. Running snapshots print
`running/WORKER_RUNNING` with exit 0 (start, wait, and Linux run use exit 30). Missing
status returns `fail/WORKER_LOST` with exit 20, without marking state lost.
On Mac, when the matching owner records a gone or reused worker PID, the current status is still running,
and the step lock remains held, running `wait` and `status` responses instead print
`status=running code=WORKER_ORPHANED`. They perform no signals or recovery writes.
`wait` prints the orphan line and returns 30 immediately; `status` returns 0.
Claude MUST call `start` again on `WORKER_ORPHANED` so that the Mac launcher can recover the orphan before retrying.
Repeated `wait` calls alone cannot recover it.

`wait` MUST read only status whose attempt matches `.current`, ignoring older
results, and recheck current before returning a terminal result. Default and
maximum bounds are 110 seconds, with a real two-second poll. The optional
test-only `CAMPAIGN_BOARD_WAIT_POLL` accepts 0.1 through 2 seconds. Explicit
bounds MUST be integers from 0 through 110. Bounds up to two perform an
immediate snapshot without polling. Larger bounds reserve two seconds for
in-flight file operations; the deadline is checked before every polling helper,
including operations within lost marking. Mutex waits use only the remaining
time. The wait bound assumes each local file operation finishes within the
two-second reserve; it does not bound a stalled local file operation.
A timed-out operation returns running/30 rather than guessing loss.

When the lock appears free, wait takes the state mutex and then the step lock
non-blocking on its own fd 7. Busy means running (30), with no state write.
Once acquired, it re-reads current and status and may mark only that current
attempt `lost` if its status is still running or missing. It holds both locks
through the write, then closes fd 7 and releases the mutex. A delayed duplicate
can acquire the lock only afterward, sees its terminal `lost`, and returns 30
without running the command. A status for an older attempt is missing for
current and MUST be superseded by its lost record, even if the older status
is terminal. Preservation applies to a terminal status for the current attempt
or a newer attempt observed when rechecking current, never to a superseded
older attempt. An existing malformed status MUST be preserved.
Wait MUST never close or unlock the worker's fd 9.
Orphan diagnostics run inside the deadline-checked poll; their nested helper
calls use the same deadline. Timeout prints a cached running code without
starting any subprocess, re-reading current, or probing liveness. It omits the
attempt, since a previous snapshot may be stale. An immediate orphan result
includes the attempt rechecked during its diagnostic.

Each valid `wait` MUST print exactly one progress line:

- Terminal status: the stored `last`, returning 0, 10, or 20 by status.
- Live current attempt or expired deadline: `status=running code=WORKER_RUNNING`
  (or `WORKER_ORPHANED` on Mac as described above), with the observed current
  attempt when available, returning 30.
- Current attempt with a free lock and no matching terminal result:
  `status=fail code=WORKER_LOST` with its attempt, returning 20.

An absent current attempt returns `WORKER_LOST` without an attempt field. An
empty terminal result returns `fail code=STEP_NO_RESULT` and 20. Calling
`start` again resumes an idempotent step after a lost worker.

## Foreground worker body

`cb_run_attempt <step> <attempt> -- <command...>` MUST validate all arguments
before touching files or installing traps; invalid input returns 2. It takes
the step lock itself with a wait of up to two seconds, returning 30 without
writing state if still held. It then checks `.current`, closing its descriptor
and returning 30 if superseded.
Before any startup write, it MUST also reject its own already terminal status
(`ok`, `skip`, `need-user`, `fail`, or `lost`), closing its descriptor and
returning 30 without running the command. A `skip` result is stored as `ok`
with a `status=skip` progress line.
It writes the owner and `running` with `startedAt`. This startup acknowledgement
is published without acquiring the state mutex because the launcher holds
that mutex while awaiting it. Terminal publication retries the mutex only while
busy, as specified above, checks `.current` again, and preserves any newer
attempt's file and any existing terminal result for its own attempt. A terminal
write skipped because its own attempt already has a terminal status MUST
return 30, propagated to the caller of `cb_run_attempt`.

The worker runs the command as a waited child in the SAME process group,
with stdin from `/dev/null`. It MUST NOT enable job control or detach work.
The command MUST wait for its own children and preserve inherited fd 9.

Stdout and stderr MUST be appended to `logs/<step>-<attempt>.log`. Only stdout
supplies result lines; the last line starting with `@@board` is the candidate.
Log and capture files MUST have mode 600. The output sink MUST write to files
and discard its own stdout so a closed worker stdout or dead pipe is harmless.
Exit 0 maps to `ok`/0, 10 to `need-user`/10, and every other exit to `fail`/20.
The candidate MUST name the running step, and its attempt MUST be absent or
equal to the running attempt. A missing attempt is added. Its status MUST be
`ok` or `skip` for exit 0, `need-user` for exit 10, and `fail` otherwise.
A parseable candidate that fails these checks becomes
`fail code=STEP_RESULT_MISMATCH`. A missing or unparseable candidate becomes
`fail code=STEP_NO_RESULT`. Both include the attempt and return 20.

Every error return after ownership is accepted MUST clean temporary files and
close its lock descriptor. On TERM, INT, or HUP before terminal publication,
a foreground worker MUST stop the child tree and reap its direct child. A Mac
launchd worker leaves group termination to launchd on exit. Both store
`fail code=WORKER_KILLED` under the mutex only if current still matches and
the attempt has no existing terminal status.
It then cleans up, restores caller traps, re-raises to its real PID, and exits
with 128 plus the signal number even if the caller trap returns. After terminal
publication a signal MUST preserve the committed result. Normal returns MUST
also restore caller traps.

Setup and child PID registration defer cleanup by recording a pending signal;
the worker checks pending signals after setup operations and immediately after
registering the child. The child also checks the inherited pending signal
before launching the command. Ignoring signals during this interval would
lose them in Bash, so the pending-signal trap records them; `trap ''` is used
only during cleanup to prevent re-entry. Terminal publication defers cleanup
through the successful rename and terminal-written flag. Pipeline statuses
MUST be captured immediately, with missing entries defaulting to failure.

Foreground-only tree cleanup in `install/lib/worker-signals.sh` stops ancestors
while discovering descendants, then sends TERM and resumes them so parents can reap; KILL is the bounded fallback. It MUST
NOT signal the worker's shared process group. Native process-list permission
is needed for this cleanup; the kernel lock still protects against replacement
while any surviving child retains its descriptor. These helpers are loaded
only by `cb_run_attempt`; the Mac launchd worker never invokes tree cleanup.
The protocol's sole signalling command re-raises to the worker's own real PID
(`$BASHPID`, with the documented Bash 3.2 fallback).

`CAMPAIGN_BOARD_TEST=1` gates fault/delay/barrier hooks used by the regression
suite. They do not affect production. Persistent files are only the documented
current, JSON, lock, mutex, owner, and per-attempt log files; successful operations
remove temporary status, owner, current, and capture files.

Mac launchers also persist `launchd/<label>.plist`, per-attempt `.launchd.log`
files and the mode-600 `env` file. The worker sources that file before the step;
the default is `export PATH=/usr/bin:/bin:/usr/sbin:/sbin`. After sourcing, the
worker verifies that `cb_home` still equals its expected root; a change is logged
and exits 20 before any attempt runs. The plist uses `ProcessType=Interactive`.
The plist passes only the explicit state override and selftest duration, plus
`CAMPAIGN_BOARD_CI_RUNNER=1` and `RUNNER_ENVIRONMENT=github-hosted` for that attempt
when both caller values match on Darwin. It never copies the caller's environment
or forwards test controls or API credentials.
`CAMPAIGN_BOARD_LAUNCHCTL` accepts an absolute executable path only under
`CAMPAIGN_BOARD_TEST=1`. There are no launcher signal or group-probe hooks.
Production always uses system launchctl. Fake tests wait for supervised finite
jobs to exit and signal only test-owned child handles. Real tests clean up by
unique job label and require the explicit `CAMPAIGN_BOARD_REAL_LAUNCHD=1`
opt-in in Job M on the public beta repo. Job M also starts and waits for a real
selftest from a board copy and state directory with spaces and Hebrew names.

### Job M full clean Mac installation

The `mac-install` job in `.github/workflows/mac-install.yml` (beside the worker job,
so one manual dispatch runs both) is the clean-installation part of Job M.
Its job-level public repository guard prevents paid private-repository runs.
It runs independently on `macos-15` and `macos-15-intel`, with fail-fast disabled
and a 45-minute job limit. The driver has a shared 36-minute installation budget,
per-phase deadlines and bounded native commands, leaving time for driver npm
dependencies and the unconditional cleanup/summary step. Neither job uploads
raw logs. The `mac-worker` job stays the focused worker job.

`scripts/ci-mac-install.mjs` refuses outside Darwin, GitHub Actions, a
`github-hosted` runner, the explicit CI flag and validated repository/commit pins.
Its pure `runMacInstallation` takes injected runners, actions, clocks, recording
and diagnostics. The CLI resolves the real account home with id/dscl and refuses
preexisting board state, checkout, venv, credentials or board launchd jobs.
It uses the guide's exact secure-transport curl flags, its single bootstrap hash,
a fresh mktemp directory, and shasum verification before executing bootstrap.
All buyer commands use separate absolute executable/argument vectors. The
workflow checkout supplies only the driver and tests; deps installs inside the
new account-home checkout, using the product's ordinary workers and downloads.

The ordered expectations are maintained in the driver's `EXPECTED` table:

| Command or phase | Required terminal result/evidence |
| --- | --- |
| bootstrap prepare, save-instructions | `ok/PREPARE_OK`, `ok/INSTRUCTIONS_SAVED` |
| bootstrap check | Both check and bootstrap-check agree on `ok/CHECK_OK` or `ok/CHECK_NOTES` |
| bootstrap clt, clone | `skip/CLT_PRESENT`, `ok/CLONE_OK` |
| platform | `ok/PLATFORM_OK`, with prior no-filter consent supplied by this runner experiment |
| node, python | `ok/NODE_OK` or `skip/NODE_PRESENT`; `ok/PYTHON_OK` or `skip/PYTHON_PRESENT` |
| claude-find, claude-install, claude-find | Missing CLI, actual `ok/CLAUDE_INSTALLED`, then `ok/CLAUDE_FOUND` |
| claude-status | `need-user/CLAUDE_LOGIN`; never invoke claude-login |
| deps, browser | `ok/DEPS_OK` or `skip/DEPS_PRESENT`; `ok/BROWSER_OK` or `skip/BROWSER_PRESENT` |
| answers-ready, configure | `ok/ANSWERS_NONE`, private answers.json containing only name/fact with ASCII and Hebrew, then `ok/CONFIGURE_OK` or `ok/CONFIGURE_PRESENT` |
| doctor before stand-in | `fail/DOCTOR_FAIL`; an additional product-environment JSON report has exactly one failed id, claude-oauth |
| CI python-sandbox probe | Installed venv imports Pillow/numpy/scipy/certifi, allowed read/write succeeds, outside read/write is denied |
| launcher | `ok/LAUNCHER_OK` or `ok/LAUNCHER_HOME` |
| stand-in and doctor | Installed CLI parses loggedIn=true and subscriptionType=max; `ok/DOCTOR_OK`; OAuth and Max pass |
| first-start | `ok/FIRST_START_OK` or `need-user/FIRST_START_MANUAL`; two HTTP 200 board markers on the port in server.json |
| preview fixture | Build and start the existing Windows CI fixture inside the installed checkout, then two HTTP 200 preview markers |
| real worker evidence | Both existing opt-in real-launchd kill tests pass, not skipped |
| stop, uninstall preview, uninstall --yes | `ok/STOP_OK`, `need-user/UNINSTALL_CONFIRM`, `ok/UNINSTALL_OK` |

Each worker start accepts only `start/WORKER_STARTED` or
`running/WORKER_RUNNING`; wait repeats `running/WORKER_RUNNING` within its
phase budget, checks attempt continuity, and accepts only that phase's terminal
results. Unexpected machine lines, exit/status disagreements, truncation and
timeouts fail the named step. The two real-launchd tests already prove caller
process-group termination survival and worker-main SIGKILL recovery, including
the old child's disappearance and empty old group before a replacement attempt.
The driver runs and inspects their JSON results with
`CAMPAIGN_BOARD_REAL_LAUNCHD=1`; no product fault hooks are used in installation.

The product doctor includes `python-sandbox`, using stage 5.2's interpreter
resolver and shared `buildAssetFilesystemPolicy` (including
`installerSandboxReads`). The probe has its own `buildPythonSandboxProfile`
Seatbelt profile and `buildPythonSandboxArgv` bubblewrap argv; it does not reuse
the landing-page process launcher. On macOS it preserves both lexical and real
read paths, including uv minor-version aliases, with literal ancestor metadata.
It uses `(allow default)` for non-file operations, so a pass proves filesystem
visibility and imports, not Claude Code's sysctl or mach-service allowlists.
It imports Pillow, numpy, scipy (including ndimage), ssl and certifi with `-I -B`,
creates an SSL context using certifi's CA bundle, and proves allowed file I/O.
Networking is disabled. A private `.council-python-private-*` folder in the
actual account home holds a canary: both reading and writing it must raise
PermissionError on macOS. A visible, read-only fixture must also reject writes.

Each doctor run starts two sandboxed programs, a control and Python, sharing
one 30 second limit measured from just before the control starts. If the
successful control exhausts the budget, Python is not started and the probe reports `timeout`.
Before Python, the probe runs `/usr/bin/true` on macOS or `/bin/true` on Linux
under the exact same sandbox profile/argv prefix, working directory and
environment. A cancelled control reports `cancelled`, an inconclusive warning.
Every other failed control means the sandbox could not start: `startup` is
an inconclusive warning. After a successful control, a nonzero Python exit
without the start marker is positive evidence that stage 5.2's rules hide the
interpreter or its base installation (M16), reported as `interpreter`.

The Python child prints a start marker before imports and a separate failure
marker only for image imports, TLS context creation or allowed file I/O,
including reading the expected-readable fixture. That marker with a nonzero
child exit, or the M16 evidence above, makes this check fail only when stage 5
is enabled. Deliberately denied operations remain boundary assertions.
ENOSPC/EDQUOT on the allowed write report `storage`, an inconclusive warning.
Startup rejection, timeout, cancellation, unexpected signal exits (`crashed`),
unsupported platforms, release-switch issues and boundary assertions are also
inconclusive warnings, so this check cannot block launch in those cases.
No unsandboxed fallback or synthetic pass is used. Job M calls the same probe
and additionally requires an installed venv and installer-owned read grants.

The child stays in the doctor's process group. The 30-second deadline and
catchable signals kill and await it before removing both fixture folders. At probe startup,
owned direct directories matching the exact probe/canary naming patterns and
older than ten minutes are removed from the expected temp/home parents;
symlinks are never followed. This recovers remnants after uncatchable SIGKILL.
Cleanup failures are recorded separately as `cleanupFailed` and in the doctor
summary; they never override the evidence-based pass, warn or fail status.
Native tests that write into the real home require the explicit opt-in
`CAMPAIGN_BOARD_NATIVE_HOME_TESTS=1`.

An image-preinstalled Claude is recorded with `@@ci claude-preinstalled=1` and
temporarily quarantined so the installation path is exercised, then restored
during cleanup. The stand-in is the same fixed, nonsecret JSON as Windows Job A.
The Mac adapter tries the default Keychain generic-password service
`Claude Code-credentials`, account resolved by id -un, without replacing an
existing item. Only the installed CLI and system security tool are trusted to
read the new entry. If that storage is unavailable or unrecognized, it removes
the entry and tries the documented private `~/.claude/.credentials.json`
fallback. No custom CLAUDE_CONFIG_DIR or OAuth environment override is inherited.
The installed CLI's auth status is parsed in-process; only the boolean outcome
is emitted. Both doctors must independently recognize the stand-in too. See
[Claude credential management](https://code.claude.com/docs/en/authentication#credential-management)
for the platform storage contract. Changes in CLI storage fail this experiment
instead of manufacturing a passing auth response.

FIRST_START_OK gets a bounded Terminal probe. If it cannot serve the board, or
FIRST_START_MANUAL is returned, the driver starts the exact stored launcher
without Terminal and reports `first-start-mode=background`; successful Terminal
delivery reports `first-start-mode=terminal`. It does not substitute a direct
Next invocation. This proves launch readiness, not a real buyer's interactive
Terminal handoff, Claude login, subscription authorization, paid inference or
filtered Mac network. The runner's resource rule only softens the documented
memory/disk checks; sandbox failure is never softened.
The Mac finish initializer preserves the two resource-rule flags through its
clean environment only when both identify an opted-in GitHub-hosted Darwin
runner. Previously env -i dropped them, so the standard 7 GB Apple silicon
runner would fail the doctor's normal memory minimum even after passing the
bootstrap CI gate. These resource-rule flags are omitted for ordinary Mac
callers and Linux. Every finish caller, including Linux/WSL through
`install/linux/run.sh`, also receives `USER` and `LOGNAME` from a successful,
validated `id -un` lookup; if it fails or the name is invalid, both are omitted.
Terminal may not inherit the runner flags, which is another reason
the CI experiment has an explicit background-launcher fallback.

Raw command stdout/stderr remain private under `RUNNER_TEMP/job-m`, never
uploaded. The job emits validated `@@board` lines, fixed `@@ci` evidence,
redacted diagnostic tails and the final phase table. Auth output is ineligible
for diagnostic tails. A private ownership journal makes cleanup work in the
workflow's separate `--cleanup` process after failure or cancellation. Cleanup
always attempts credential removal independently of stop/job cleanup failures.
The successful path removes the stand-in before asserting `left-state`,
`left-launcher`, `left-jobs`, `left-plists`, `left-venv`, `left-tools` and
`left-credential` are 0. `left-board` and `left-business` must be 1, with the
configured profile unchanged. The board checkout and business data remain by
design; cleanup never recursively deletes them. The job cannot run if the
runner itself never starts, and hosted-runner execution remains necessary to
validate downloads, code signing, Keychain access and timing on both chips.

## Mac tool installation steps

The foreground Bash 3.2 entry points under `install/steps/` run after the worker
sources the saved account environment. Each appends tool output to a mode 600
`logs/<step>.log`, prints one catalog message followed by one final protocol
line, and returns 0 for success or a skip, or 20 for failure.

| Step | Success | Already ready | Failure |
| --- | --- | --- | --- |
| `node` | `NODE_OK` | `NODE_PRESENT` | `DOWNLOAD_HASH`, `DOWNLOAD_FAILED` |
| `python` | `PYTHON_OK` | `PYTHON_PRESENT` | `PYTHON_FAILED`, `DOWNLOAD_HASH`, `DOWNLOAD_FAILED` |
| `claude-install` | `CLAUDE_INSTALLED` | `CLAUDE_PRESENT` | `CLAUDE_INSTALL_FAILED` |
| `deps` | `DEPS_OK` | `DEPS_PRESENT` | `DEPS_FAILED`, `NODE_MISSING` |
| `browser` | `BROWSER_OK` | `BROWSER_PRESENT` | `BROWSER_FAILED`, `NODE_MISSING`, `DEPS_MISSING` |

Native tool selection can also fail with `PLATFORM_UNSUPPORTED`. `UV_OK` is
an internal Python log milestone; it does not emit a second protocol result.
Node and uv versions and SHA-256 digests come from `tools.lock.json`. The
library returns 3 for a download hash mismatch and 2 for other download or
archive errors. Downloads use HTTPS and the endpoint allowlist, including
redirects, with `CURL_CA_BUNDLE` when exported or Apple's system trust otherwise.
Downloads have per-asset byte caps in the lock and a 60-second stall limit
below 1024 bytes per second. Extraction folds case and rejects case aliases,
traversal, outside links, link chains, members underneath
links, special files and ambiguous names before extracting into a staging
directory next to the final tool. Only completed extraction is renamed into
place. These archives require ordinary ASCII member names without spaces;
the board, state and account paths may contain spaces and Hebrew.

There are two exceptions to our own pinned artifact hash checks:

- The official Claude installer URL in `tools.lock.json` changes in place.
  After prior buyer consent, `claude-install` downloads it with the same HTTPS,
  endpoint and private-file rules. It requires a shell shebang and a size below
  the lock's byte limit (currently 1 MB), records its SHA-256 in the private step log, runs it with `/bin/bash`,
  checks the resulting CLI against `rules.json`'s `claude.minVersion`, and runs
  `/usr/bin/codesign --verify --strict -R='anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW"'` on every candidate, including before a
  skip. Candidates without Anthropic's signature are passed over, including npm
  wrappers. The selected native path is recorded in the private log and the
  Claude block in `env`, so the board uses that executable. It refuses root. Only a fake
  script installed through the test curl under `CAMPAIGN_BOARD_TEST=1` skips
  the signature check. Installer output stays in the private step log.
- Chromium and its companion artifacts use the pinned Playwright package's
  own downloader and built-in HTTPS hosts. Download-host, browser-cache and
  skip-download and platform overrides, including `npm_package_config_playwright_*`
  aliases, are removed. We do not pin Chromium
  hashes separately or apply our curl redirect allowlist to that downloader.

Python builds are verified by uv's built-in hashes, wheels by
`--require-hashes`, and npm packages by `package-lock.json` integrity.
Inherited `UV_*`, `PIP_*` and npm configuration variables (any case) are
cleared, except for `npm_config_cafile` in any case. `NODE_TLS_REJECT_UNAUTHORIZED`
is removed; CA settings and proxy variables are preserved. npm additionally
runs through `env -i` with an explicit PATH, account HOME, temporary directory,
CA and proxy allowlist, plus `--userconfig=/dev/null --strict-ssl=true`.
Non-identifier npm variables cannot bypass that allowlist.

Python is installed by the pinned uv into `tools/python`, with a managed venv
at the account database home plus `/.campaign-council-venv`. Its success marker
contains the requirements lock digest and Python version, and a skip also
requires a passing import probe. Dependencies use the package-lock digest and
Node version, and a skip also requires `node_modules/.package-lock.json` and
executable Playwright and Next entry points. Chromium uses the locked Playwright
version; a skip also requires all dry-run install locations and their expected
executables. A complete cache repairs a missing or stale marker without a
download. Missing cache files trigger an ordinary install, then a forced install
only if the cache remains incomplete. Both latter markers
live in `node_modules`, so a dependency reinstall invalidates the browser marker.
uv downloads Python through the GitHub python-build-standalone mirror listed in
the lock and uses `--no-bin` with `UV_PYTHON_INSTALL_BIN=0`, leaving the account's
`~/.local/bin` untouched. Every command runs in the foreground and is waited for.

Only `CAMPAIGN_BOARD_TEST=1` enables absolute-path overrides for
`CAMPAIGN_BOARD_CURL`, `CAMPAIGN_BOARD_SYSCTL`, `CAMPAIGN_BOARD_TOOLS_LOCK`, and
`CAMPAIGN_BOARD_VENV`. In that mode the account home for these steps is the
protocol state root. `CAMPAIGN_BOARD_STATE_DIR` follows the shared protocol
rules even outside test mode. Real Node and uv download, extraction and version
tests are opt-in via
`CAMPAIGN_BOARD_REAL_DOWNLOADS=1` on macOS.

## Mac platform and account steps

`board.sh start` / `wait` / `status` accept `selftest`, `platform`, `clt`,
`node`, `python`, `claude-install`, `deps`, `browser` and `configure`. `claude-find`,
`claude-login`, `claude-status`, `doctor`, `launcher` and `first-start` are foreground commands with one
result line and exit 0, 10 or 20. Unknown command and step names are refused.

`platform` reads the shared version, chip, memory (including tolerance) and
home-volume disk rules. It refuses root. Low recommended memory prints a
catalog warning; memory below the minimum fails. On Darwin with both
`CAMPAIGN_BOARD_CI_RUNNER=1` and `RUNNER_ENVIRONMENT=github-hosted`, the `platform`
step prints the existing low-resource messages and continues only for memory and
disk checks listed in `rules.json` `ciRunner.softens`. Every Mac endpoint is checked
with Apple curl system trust and compared with Mozilla fingerprints and issuer
key identifiers using the check script's chain method. A host that fails system
trust names the affected site using the catalog, without printing network output.
Networks requiring an explicit proxy are not supported at launch; transparent
filters such as NetFree are in scope. Probes inherit the worker's environment,
and proxy values are never expanded into command arguments. The launchd plist
does not copy the caller's proxy environment. The clean npm environment also
excludes proxy variables. If system trust passes but the direct certificate probe
has no usable chain, it retries once, logs that
inspection could not be determined, and treats that host as not filtered. Root
inspection returns 0 to continue, 1 for blocked, and any other value becomes
PROTOCOL_ERROR rather than FILTER_BLOCKED.

After consent has been obtained by the caller, inspection exports only public
System/login certificates whose self-signed root verifies the observed chain,
is absent from the Mozilla roots, and passes Apple's SSL trust check for that
host. Unrelated roots are not selected. `ca/inspection.pem` contains those roots;
`ca/ca.pem` combines `/etc/ssl/cert.pem` with them. Both are mode 600 inside a
mode 700 folder. The CA block exports CURL_CA_BUNDLE, SSL_CERT_FILE,
npm_config_cafile and REQUESTS_CA_BUNDLE to the combined file; NODE_EXTRA_CA_CERTS
points only to inspection.pem. A clean network removes only the owned CA block.

Owned CA and Claude blocks in the mode 600 `env` file are rewritten atomically
under `env.lock`, preserving PATH and other lines. `clt-requested` records the
Apple dialog request. The step checks for a running installer first and returns
CLT_INSTALLING before probing git. Otherwise it verifies the selected developer
directory's git plus a successful system git version before proceeding.
If git fails in a selected `*.app/Contents/Developer` folder, CLT_LICENSE asks
the user to open Xcode and accept its terms. A broken CLT-only directory falls
through to another installation request.

All three foreground Claude commands reject non-Darwin platforms before setup.
Claude discovery checks the caller's configured executable (captured before
loading env), then the saved executable, using the shared resolver's absolute
path, control-character, regular file and execute rules, then PATH,
the account's local bin and npm's global prefix. Each version/prefix probe has a
five-second bound. The selected path is persisted without resolving its symlink,
so self updates keep working. Account status has a 20-second bound, suppresses
stderr and retains JSON only in memory. The pinned Node parses only loggedIn,
subscriptionType and planTier; before Node is available, native plutil performs
typed key extraction. As in doctor.mjs, a nonblank subscriptionType takes
precedence; otherwise planTier is used and a `max*` planTier counts as max.
Both parsers return the normalized tier or `missing`; only the foreground status
handler compares it with `claude.requiredSubscriptionType` from rules.json.
Every present incompatible tier fails CLAUDE_TIER. Only when both tier fields
are absent or blank does CLAUDE_TIER_UNKNOWN warn while returning ok.
No identity fields are printed or written to logs.

Login atomically writes mode 700 `login.command` from a fixed Bash template and
an absolute, validated, shell-quoted executable, then opens it in Terminal with
a ten-second bound. Before `auth login`, the script exports the discovery PATH
and the five saved CA variables from the owned CA env block, each quoted with
Bash `printf %q`, so an already-running Terminal does not need to inherit them.
The login remains interactive; the caller polls status.

## Mac completion commands

`configure` is a worker step (`board.sh start configure`, then `wait configure`).
It reads only `<state>/answers.json`, passes that filename to the pinned Node
configuration script, and maps its fixed result codes and catalog messages.
The clean child environment excludes caller Node options, API credentials and
npm settings, retains saved CA settings, and disables npm lifecycle scripts.
Before configuration changes, the Claude path must exclude dollar signs,
quotes, backticks, backslashes and control characters. It is always saved with
single quotes so Next and the doctor read the same value. As soon as configuration succeeds, it removes the
answers file, then atomically saves the Claude executable in `.env.local`
under the configuration lock. A retry without answers validates the existing
profile through the application's profile loader and ensures the Claude line.
An interrupted run with answers and `.env.local` accepts `CONFIGURE_EXISTS`
only after profile validation and matching the retained name and fact. It then
removes answers before writing the Claude line. Both resume paths return
`CONFIGURE_PRESENT`. Failures before successful profile creation or validation
retain answers. Resume parsing uses an isolated environment, and lock contention
on either resume path returns `need-user/CONFIGURE_BUSY`. Under the configuration
lock, resume removes owned staging hard links to the published environment
before requiring a single link. After profile validation it also clears a matching
unfinished marker. Unrelated files and links are preserved.

An answers install creates a mode 600 `.incomplete` marker immediately after
creating its private client directory and removes it after publishing the
environment. The marker binds the checkout and answers using a digest. With no
`.env.local`, a retry may remove and rebuild only an owned real directory with
a matching private regular marker. Random client ids reuse the matching
interrupted directory. The existing configure script owns reuse and port repair.

| Command | Execution | Success | User action | Failure |
| --- | --- | --- | --- | --- |
| `configure` | Worker | `CONFIGURE_OK`, `CONFIGURE_PRESENT` | `CONFIGURE_BUSY`, `CONFIGURE_MANY`, `CONFIGURE_PORTS_BUSY` | `CONFIGURE_FAILED`, `CONFIGURE_ANSWERS_INVALID`, `CONFIGURE_EXISTS`, `CONFIGURE_NONE`, `CONFIGURE_PLATFORM` |
| `doctor` | Foreground | `DOCTOR_OK` | None | `DOCTOR_FAIL` |
| `launcher` | Foreground | `LAUNCHER_OK`, `LAUNCHER_HOME` | None | `PROTOCOL_ERROR` |
| `first-start` | Foreground | `FIRST_START_OK` | `FIRST_START_MANUAL` | `PROTOCOL_ERROR` |

Foreground platform rejection uses `PLATFORM_UNSUPPORTED`; root execution uses
`RUN_AS_ROOT`. Other entry-point infrastructure failures use `PROTOCOL_ERROR`.

`board.sh doctor` is foreground and bounded to 90 seconds. It chooses a free
loopback app port in 4310 through 4319, reads the preview port from `.env.local`
as data, and runs the pinned Node doctor with `--json` in a clean environment.
That environment includes `USER` and `LOGNAME` from `/usr/bin/id -un`, never
from the caller, because Claude Code uses `USER` to find its macOS Keychain
login. If lookup fails or the name does not match
`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`, both variables are omitted without failing.
Only `DOCTOR_OK`, `DOCTOR_FAIL` and `doctor.fail` catalog notes with validated
check ids reach the caller. Doctor summaries, actions and filesystem diagnostics
are discarded. Creation and cleanup failures return `DOCTOR_FAIL`; an exit
trap removes the temporary report on normal, failed and catchable signal exits.

`python-sandbox` is reported exactly once alongside `python` and
`python-modules`. A successful probe passes even with stage 5 disabled. An
explicit import, TLS or allowed-I/O failure inside the started interpreter,
or an interpreter/base hidden by the policy after a successful sandbox control,
is `fail` only with stage 5 enabled; all other unsuccessful outcomes are `warn`.
Missing Python or modules skip the probe and refer to their existing checks.
Unsupported platforms and closed/unreadable Linux release switches warn with
no Python repair; `stage5-native-sandbox` retains its own capability policy.
Linux/WSL uses the probe-specific bubblewrap argv with the shared filesystem
policy, read-only venv and installer grants, one writable temporary directory,
and networking disabled. Fresh `/dev` and `/proc` mounts follow all binds;
`/proc` is remounted read-only and exposes only the new PID namespace, preventing
host process roots from exposing home. Hidden files may be absent on Linux;
writes to the visible read-only fixture must still be denied.

Reports contain fixed summaries and actions, never paths or child output.
Warnings appear in direct doctor text/JSON (and the Linux doctor JSON log).
`finish.mjs doctor-result` returns only validated failing ids, so `finish.sh`
prints no warning catalog line. Only the evidence-based blocking failure maps
to `doctor.fail.python_sandbox` and recommends `board.sh start python`,
`board.sh wait python`, then `board.sh doctor`; continued failure goes to
`board.sh support-bundle --reveal`. For sandbox startup rejection, doctor may
itself be inside another sandbox: run it from the board's own terminal, or
continue. No Python reinstall is indicated for inconclusive warnings.

`board.sh launcher` generates the one catalog-named `.command` file on the
account Desktop, or in the account home if that write fails (`LAUNCHER_HOME`
and `launcher.home`). It is mode 700, with shell-quoted values and a fixed
body. `<state>/launchers.sha256` records each generated launcher hash by
`desktop` or `home`. `<state>/launcher.path` records its location for `board.sh first-start`.
First start hands it to `open -a Terminal <launcher>`, or returns
`need-user/FIRST_START_MANUAL` with the catalog instruction.

The launcher sources the saved environment while preserving the caller PATH,
then prepends pinned Node and the Claude folder. It selects a free app port,
passes the same app and preview ports to the doctor and server, checks the
doctor before starting Next on 127.0.0.1, keeps the computer awake with
`caffeinate -i -w`, and waits up to 90 seconds for HTTP 200 before opening the
browser. An unsuccessful start stops its server; a successful start waits for
that server in the Terminal window. Launcher messages come from the catalog.

`<state>/install-state.json` is a mode 600 completion marker containing exactly
`boardRoot`, `releaseCommit` (or `unknown` when unverified), and `completedSteps`.
Release lookup reads the board's own `.git/HEAD`, following a `gitdir:` file
and worktree `commondir` when present, then loose refs or `packed-refs`.
Only a resolved 40- or 64-hex id is accepted; otherwise identity is `unknown`.
It never invokes Git or `xcode-select`, discovers a containing repository, or
depends on Command Line Tools installation.
Each completed entry contains `step` and `completedAt` (UTC). A kernel lock
serializes updates; a same-directory temporary file is atomically renamed.
Entries are unique per step and retained for the same root and release. No
answers, environment values or doctor output enter the marker. Successful
foreground results are recorded before publication, except `claude-status`: it
is a probe on every platform and is never recorded. Existing old entries stay
in the marker, but `support.mjs` hides them. Workers reconcile their
stored successful result after terminal publication. Before executing a step,
the worker saves its root and release in a mode 600 atomic
`phases/<step>.<attempt>.identity.json` file under the step lock and prunes
identities of other attempts for that step. `wait` and
`status` also reconcile successful stored results only when both identities
match the current checkout, without changing phase state. Legacy results with
no identity do not enter the completion marker.
Thus their phase snapshot remains read-only, but the completion marker may be
created or refreshed. Running, failed, stale and user-action results do not
complete a step. An I/O failure is surfaced as `PROTOCOL_ERROR` by board.sh.


## Linux foreground core

`board.sh run <step>` is available only on Linux. Its fixed step list is `node`,
`python`, `claude-install`, `claude-status`, `deps`, `browser`, `configure`, and `doctor`.
Darwin and invalid arguments return usage/2. On Linux, commands other than
`run` and `help` also return usage/2. Root returns `RUN_AS_ROOT`/20 before any library loads or argument validation
on both platforms. For `run <step>`, the result names the requested step.
When plutil is unavailable, isolated Python reads the root-refusal catalog as UTF-8 and writes UTF-8 bytes; a library load failure emits the `PROTOCOL_ERROR` machine line.
Ubuntu 24.04 on x86_64 is required, otherwise `PLATFORM_UNSUPPORTED`/20.
Before `run`, the root packages action must provide `python3` and `perl`
with `perl-modules` (including JSON::PP, Fcntl and File::Temp).
The Windows worker holds this process in its foreground; there is no Linux
background worker, launcher, or separate attempt publication for this command.

`run` acquires the protocol step lock on fd 9 and retains it through the step
and its children. Busy returns one `running/STEP_BUSY` line and 30. Completed
commands print their catalog notices and exactly one validated result line
as the last non-empty line,
with exit 0, 10, or 20. Tool output stays in private step logs. Doctor appends
its JSON summary to `logs/doctor.log`. Successful steps record installation
completion under the same lock. The `claude-status` probe is explicitly excluded
from completion recording and completion summaries; it leaves every other
step's installation state unchanged.

The saved account `env` is loaded before each Linux step. Account database
paths determine the home, and Linux CA variables use
`/etc/ssl/certs/ca-certificates.crt`. Linux downloads use the `both`/`windows`
endpoint entries, isolated system Python for JSON, and `sha256sum` for hashes.
They never select a curl SSL backend. Linux uses pinned Node and uv archives,
apt `/usr/bin/python3.12` with uv Python downloads disabled, and Chromium
without system package installation. Missing apt Python is
`PYTHON_MISSING_APT`/20. Platform detection parses os-release without Python.
Linux Claude candidates from saved state, PATH or `.local/bin/claude` must
resolve directly into the account's `.local/share/claude/versions/` directory,
with a strict numeric `major.minor.patch` filename. The target must be an owned
regular ELF executable with one link and no group/other write permission.
Before executing any candidate, fetch its version's `manifest.json` from
`https://downloads.claude.ai/claude-code-releases/` through the allowlisted
HTTPS fetch with a 64 KB cap. Isolated Python validates the `linux-x64` entry's
lowercase SHA-256 checksum and positive integer size. The binary is opened
once, checked and hashed through that descriptor, then executed through
`/proc/self/fd/<n>` using the same descriptor. This prevents path replacement
between the check and the `--version` probe; it does not freeze file contents.
A process running as the buyer's own user can change those contents, the
board's own scripts and its settings. Such same-user tampering is outside
what any check here can stop; the Mac codesign check has the same limit.
Missing or mismatching manifests
reject the candidate without execution. The official installer is the fallback;
its installed candidate must pass the same checks and minimum version probe.
Saved `CAMPAIGN_COUNCIL_CLAUDE_BIN` is `<account home>/.local/bin/claude` when
that account-owned symlink points in exactly one hop to the verified versions
file, so native self-updates remain visible. Its raw link text must equal the
canonical absolute versions path or its canonical relative path from `.local/bin`.
Its parent must be the literal, resolved `<account home>/.local/bin` path.
For both links and direct versions paths, every directory from home through
`.local/share/claude/versions` must be a real directory owned by the account,
with no group/other write permission. Links also require that rule for `.local/bin`.
Every ancestor from `/` to home's parent must be a real directory owned by root
or the account, with no group/other write permission unless sticky. Home itself
must satisfy the stricter account-owned, non-writable rule even when sticky.
Before validating candidates, Linux `claude-install` removes group/other write
permission from exactly these existing account-owned real directories:
`.local`, `.local/bin`, `.local/share`, `.local/share/claude` and
`.local/share/claude/versions`. It never follows a directory link, changes home
itself or a foreign-owned directory, or adds permissions. This repairs existing
0775 directories from umask 002 to 0755; offline checks remain strict and never
repair permissions. Without a safe link, save the verified versions file path
only when its own directory checks pass. Unsafe directories that cannot be
repaired cause `CLAUDE_INSTALL_FAILED`, without saving a path inside them.
Linux configure, launcher and doctor
repeat the offline structural checks on the saved path's current target:
location, owner, mode, single link and ELF, plus these strict symlink rules
whenever the saved path differs from its resolved target. Doctor fails with
`DOCTOR_FAIL` before running `doctor.mjs` if the saved path fails those checks.
The app runs the saved path on every agent start without repeating the check.
A self-updated version is checked structurally only; the release-manifest hash
covers the version installed by `claude-install`.
Mac signature checks remain Mac-only.
Configure uses the shared finish implementation with
`inbox/answers.json`; successful configuration removes that answers file.

`CAMPAIGN_BOARD_TEST=1` additionally gates absolute `CAMPAIGN_BOARD_UNAME` and
`CAMPAIGN_BOARD_OS_RELEASE` fixtures. Production always uses `/usr/bin/uname`
and `/etc/os-release`; curl and tools-lock overrides are also test-only.
Linux `run` unsets `CAMPAIGN_BOARD_STATE_DIR` before acquiring its lock unless
`CAMPAIGN_BOARD_TEST=1`, keeping production state in the account's default path.
Docker integration tests require
`CAMPAIGN_BOARD_DOCKER=1`; real Node/uv/Python/Claude downloads additionally require
`CAMPAIGN_BOARD_REAL_DOWNLOADS=1`.

## Verified Mac entry

FROZEN interface between releases: `save-instructions-local <guide> <bootstrap>`
validates the two inputs and writes `saved.md` beside the guide. S's updater runs
T's bootstrap using this interface, so future releases must preserve it. The
inputs must be named exactly `guide.md` and `bootstrap.sh` in an owned mode 700
folder whose basename matches `^\.update-pin\.[A-Za-z0-9]{8}$`.
The existing-target branch of `clone` is also frozen: `<repo> <sha> clone`
performs read-only reuse verification and returns
`@@board step=bootstrap-clone status=skip code=CLONE_PRESENT` only on success.
It must never fetch, write or move the existing checkout.

`install/mac/bootstrap.sh <owner/repo> <sha>` accepts `prepare`,
`save-instructions`, `save-instructions-local <guide> <bootstrap>`, `check`, `clt`, `wait-clt` and `clone`. The entry guide
requires a fresh mktemp directory and shasum check-file verification before
running bootstrap. `prepare` creates or validates an owned real state directory
and sets mode 700, emitting only its machine line on PREPARE_OK. Failures retain
their catalog line. Downloads use Apple curl
with Secure Transport, HTTPS only and bounded calls. An exclusively created
mode 600 temporary file is published only over an owned regular destination;
links, hard links and unrelated types are refused. `check` verifies its generated
built-in hash before running the compatibility check, then emits the check
output and a bootstrap result. Every download has a 1 MiB byte cap.
`save-instructions` verifies CB_INSTALL_SHA256 against the downloaded guide
with its hash block replaced by a fixed placeholder, and checks its bootstrap
row against the running bootstrap bytes. The generator computes the normalized
guide hash first, embeds both constants, then pins bootstrap in the entry guide.
Only after both hash checks, save-instructions records its validated invocation
as repository: <owner/repo> and sha: <sha> inside the saved copy's hash block.
Those coordinates and the pinned bootstrap hash let resume repeat verification
without the original URL; no value is taken from the destination checkout.

Clone has a 540-second internal bound; Claude uses a 600000 ms tool timeout
for every command. Reuse requires a real `.git` directory with no worktree,
bare, fsmonitor, hooksPath or include settings. Only extensions.refstorage set
to files or reftable and extensions.objectformat set to sha1 are allowed.
Fresh clones remove
the default `core.bare=false` setting before verification. Git runs with clean
system/global configuration and replacement objects disabled. The verifier
compares actual regular-file modes and unfiltered hashes to the pinned tree,
ignores the index, and accepts extra paths only when ignored by a verified
tracked ignore file. It never alters an existing checkout. CLT_MISSING directs
a direct clone caller back to the Apple tools flow. Reuse verification has a
120-second bound, one hash-object --no-filters --stdin-paths process and one
long-lived check-ignore --stdin -z process. Real mismatches return
CLONE_FOLDER_EXISTS; timeouts and verifier crashes return retryable CLONE_FAILED.
The verifier unlinks its temporary paths file immediately after creation and
keeps the descriptor, so a killed verifier leaves no paths file behind.
Every resumed conversation, whether using the original installation sentence
or the saved-copy resume sentence, repeats steps 0-2 using the repository and
sha in the saved guide's own hash block. Only CLONE_OK or CLONE_PRESENT in the
current conversation permits any board.sh command, including support-bundle.
Before that, repeated failures stop and ask the buyer to send the shown code
to support. Bootstrap never sources or executes files in the destination folder.

`board.sh answers-ready` is a foreground command. It opens and validates the
owned real state directory and sets mode 700. An existing regular owned
single-link answers.json is preserved with `ok/ANSWERS_RETAINED`. With no answers,
the current checkout is checked through finish.mjs configure-present; success
returns `ok/CONFIGURE_READY`. Exit 10 returns `need-user/CONFIGURE_BUSY` and
requires waiting and rerunning answers-ready. A timeout returns
`fail/PROTOCOL_ERROR`, never ANSWERS_NONE. Other unsuccessful configuration
checks return `ok/ANSWERS_NONE`. Only explicit
`answers-ready --replace` removes safe retained answers and returns ANSWERS_NONE.
An unsafe directory or
answer path returns `need-user/ANSWERS_UNSAFE` without reading answers or
following links. Step 8 always begins with answers-ready. ANSWERS_RETAINED and
CONFIGURE_READY run start/wait configure before any questions; historical phase
success never skips configure. Only ANSWERS_NONE or CONFIGURE_ANSWERS_INVALID
followed by explicit replacement permits asking and writing new answers.

Persistent approval is recommended only for start, wait, status and answers-ready
with no arguments when the offered rule names exactly that subcommand with no
argument wildcard. Any prompt containing --replace requires one-time approval.

## Windows entry

`install/windows/bootstrap.ps1` is a standalone foreground entry. Its only
release substitutions are `BoardZipUrl`, `BoardZipSha256` and `BoardCommit`.
It accepts an ASCII GitHub release ZIP URL, checks the downloaded SHA-256,
extracts individual safe entries, and verifies the exact `MANIFEST.sha256`
file set and commit header. The release writer's `campaign-council/` prefix is
removed during extraction. Limits are 20,000 entries and 1 GiB uncompressed,
validated for the whole archive before any target files are created. Manifest
names use ordinal, case-sensitive set comparison in both directions before hashing.
Links, duplicate paths, device names and paths escaping the release are refused.

All Windows state is beneath an absolute local `%LOCALAPPDATA%\CampaignBoard`:

- `dl/board-<32-hex>.zip.part`, renamed to `dl/board-<zipSha256>.zip` after hash checking.
  Curl receives only ASCII tokens and a relative output filename. Its working
  directory is set through the process API, with an eight-minute timeout. Each run
  uses its own part name. Curl receives `-q -fsSL --proto =https --proto-redir =https
  --max-filesize 268435456 --ssl-revoke-best-effort --retry 3 --speed-limit 1024 --speed-time 60` before `-o` and
  the URL; configuration files cannot override these defaults.
- `releases/<commit>.partial-<random hex>` holds extraction until verification.
  A verified tree becomes `releases/<commit>`. Before creating a partial folder,
  bootstrap hashes the ZIP manifest stream and reuses an existing release only
  if its manifest hash matches and its full manifest verification passes.
  Otherwise extraction proceeds; a damaged or differing release is moved to
  `<commit>.bad-<random hex>`. Both moves retry I/O and access failures up to ten
  times with 500 ms back-off. A redundant partial folder is retained if the
  existing release verifies after extraction.
- `current.json` is atomically replaced only after verification. Its keys are
  `commit` (40 lowercase hexadecimal digits), `zipSha256` (64 lowercase hex digits), and
  `manifestSha256` (64 lowercase hex digits, SHA-256 of the exact verified
  `MANIFEST.sha256` bytes). An older pointer without `manifestSha256` returns
  `need-user/BOOT_RERUN`: paste the installation sentence again.
- `phases/` contains the elevation request and result records described below.

Bootstrap returns 0 for `BOOT_OK`, 10 for `need-user/BOOT_BUSY` (wait a minute and paste again), or 20 for `BOOT_UNCONFIGURED`, `BOOT_URL`,
`BOOT_PATH`, `BOOT_DOWNLOAD`, `BOOT_CURL_OLD`, `BOOT_TLS`, `BOOT_HASH`, `BOOT_ZIP`,
`BOOT_MANIFEST`, or `BOOT_STATE`. Before a verified catalog is available, its
human line is just the ASCII code except BOOT_BUSY; after verification it uses the Hebrew catalog.
Bootstrap holds one exclusive dl/bootstrap.lock for the whole run; contention returns BOOT_BUSY with a plain Hebrew line even before a catalog exists. Curl is bounded to 480000 ms with --speed-limit 1024 --speed-time 60. A cached dl/board-<sha>.zip is reused only when its SHA-256 matches the pin. While holding the lock, startup removes only installer-named partial download files older than one hour, skipping directories and reparse points; failure cleans only this run's download part and pointer temporary file.
Bootstrap never deletes folders; failed partial folders stay under the state root.
On a third BOOT_BUSY
in a row, ask the buyer to restart the computer and paste again; recurrence goes
to support.
Curl exits 2 and 4 mean the bundled curl is too old and return `BOOT_CURL_OLD`;
exit 63 (size limit exceeded) returns `BOOT_HASH`.
Failures never print downloaded content, exception text or user paths.

Before any Write, run the read-only first line in the applicable shell block.
It prints `Join-Path $env:LOCALAPPDATA 'CampaignBoard'`, the exact state root used
by bootstrap and Get-EntryRoot, without requiring board.ps1. Use that printed
absolute path for Write of bootstrap.ps1 and answers.json. Never substitute a
folder API or guess a profile path. On resume, Read an existing bootstrap.ps1
before overwriting it; do not Read old answers.
Use these exact invocations in the Bash tool (single quotes protect PowerShell
variables from Bash expansion):

```bash
powershell.exe -NoProfile -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; Join-Path $env:LOCALAPPDATA "CampaignBoard"'
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; & (Join-Path $env:LOCALAPPDATA "CampaignBoard/bootstrap.ps1"); exit $LASTEXITCODE'
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; $current = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA "CampaignBoard/current.json") -Raw -Encoding UTF8 | ConvertFrom-Json; & (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA "CampaignBoard/releases") $current.commit) "install/windows/board.ps1") enable-wsl; exit $LASTEXITCODE'
```

Use these exact invocations in the PowerShell tool, with a script block
so Windows PowerShell 5.1 preserves the native exit code:

```powershell
powershell.exe -NoProfile -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; Join-Path $env:LOCALAPPDATA 'CampaignBoard' }
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; & (Join-Path $env:LOCALAPPDATA 'CampaignBoard/bootstrap.ps1'); exit $LASTEXITCODE }
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command { $ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; $current = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'CampaignBoard/current.json') -Raw -Encoding UTF8 | ConvertFrom-Json; & (Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA 'CampaignBoard/releases') $current.commit) 'install/windows/board.ps1') enable-wsl; exit $LASTEXITCODE }
```

Replace `enable-wsl` with the desired phase. The same wrappers work with `pwsh`
in place of `powershell.exe`. The explicit final `exit $LASTEXITCODE` preserves
0, 10, 20 and 30 through `-Command` in Windows PowerShell 5.1 and PowerShell 7.
The initial `$ErrorActionPreference='Stop';` makes a missing pointer or release
fail before invocation. A result without exactly one `@@board` line is a failure
regardless of exit code; Claude must not treat it as completion. The read-only
path command intentionally has no protocol line. Tool timeouts are at most
600000 ms. If bootstrap is cut off by that timeout without an @@board line,
rerun the identical bootstrap command once; a second cut-off goes to support.
Fresh part and extraction directory names isolate interrupted runs. A verified
release is reused even if the previous run died before publishing current.json.

`board.ps1 <phase>` accepts exactly `status`, `enable-wsl`, `wait-enable-wsl`,
`distro`, `network`, `claude-status` or `claude-login`, plus `start <phase>`, `wait <phase>` and `worker-clean` as
described below. `source <owner/repo> <sha>` is described under Windows phase
bodies, as is `answers-ready [--replace]`; `shortcut [name]` and `first-start [name]` are described under Windows
desktop. The two Claude commands call their existing bodies in the foreground.
Unknown or extra arguments return `step=board status=fail code=USAGE` with
exit 2; invalid answers-ready arguments use step=answers-ready and exit 2;
malformed source arguments use step=source and exit 20.
Other state or I/O errors return `fail/ENTRY_STATE` with exit 20. Every result
has a Hebrew catalog line followed by exactly one protocol line. Console UTF-8
initialization belongs only to bootstrap and board, never the libraries or the
elevated wrapper.

`enable-wsl` first checks native status and Ubuntu-24.04 registration. If both
are present with Lxss State 1 it returns `skip/WSL_PRESENT` (0). Otherwise the
current token must contain Administrators SID S-1-5-32-544, including a deny-only
SID on a filtered administrator token. Membership reads WindowsIdentity.Claims
with GroupSid or DenyOnlySid claim types. Standard accounts get
`need-user/ADMIN_REQUIRED` (10) before a request is written or UAC is opened;
entering another account's credentials is not supported. It generates 16 random
bytes with `RandomNumberGenerator`, stores the 32-hex attempt, and requests UAC
in the foreground using System32 Windows PowerShell and a UTF-16LE encoded
command. The fixed command expands the release path from LOCALAPPDATA and
current.json inside the new process. Only the validated attempt is substituted
into executable text. No user path is on the command line. The command runs
only the release's `elevated-wsl-install.ps1` wrapper. Elevation uses
`[Diagnostics.Process]::Start` with ProcessStartInfo, Verb `runas`,
UseShellExecute true and WindowStyle Hidden. ShellExecute waits for the UAC
prompt to be answered, then returns without waiting for installation.
`UAC_STARTED` is printed after the click. Claude shows the Hebrew `UAC_STARTED`
catalog line before calling `enable-wsl`, with a 10-minute tool timeout.
If the enable-wsl tool call times out, Claude calls `wait-enable-wsl`. For
`running/UAC_WAITING`, Claude shows its Hebrew line asking the buyer to find
the flashing shield in the taskbar and click it, then polls `wait-enable-wsl`
again. It must not tell the buyer to wait without acting while no PID is recorded.
Cancellation checks the exception chain for Win32 error 1223 and also matches
its localized system message. The elevated install has a 60-minute native
timeout, independent of foreground polling.

Accepted risk: the release folder is writable by the same user. Same-user write
access to it already implies control of the user's session. Verification happens
at bootstrap, and the scripts are not rehashed at elevation. The elevated step
only runs `wsl --install -d Ubuntu-24.04 --no-launch` and records the outcome and
feature states. A same-user process can change the scripts before the UAC click;
this is accepted for this entry scope.

This foreground elevation contract extends the generic worker record shape:
`enable-wsl.json` includes the six standard fields plus `state` (`requested`,
`cancelled`, `ok`, `failed`), `features` (state names only, or `unknown`), and
`output` (at most 4096 UTF-8 bytes, never printed). `exitCode` is the captured
native installation exit code on completion, null on timeout or request, and
10 for cancellation. Results also include `code`; an elevated compiler-folder
failure records `ADDTYPE_TEMP`, and a native-helper failure records
`NATIVE_UNAVAILABLE`, both with exitCode 20. The foreground preserves either
failure even when a reboot is pending. Legacy results may omit `code`.
`enable-wsl.current` holds the current attempt.
`enable-wsl.request.json` separately retains `attempt`, integer UTC seconds
`startedAtUnix`, `encodedCommand`, and optional fields `elevatedPid` and
`elevatedCreatedUnix`, both initialized to null. Immediately after launch, the
foreground captures the PID and its real CIM CreationDate as UTC integer seconds
and saves both. Legacy records with absent optional fields remain readable
under StrictMode 2.
A missing result does not lose the request time or process identity. Ages are
integer differences, independent of culture, JSON date parsing and time zone.
Result records also include `startedAtUnix`; their standard `startedAt` string
is derived from those seconds. Writes use Write-AtomicUtf8 and JSON depth 20. An exclusive
`enable-wsl.entry.lock` serializes request and result reads and publication; it is not the
pending worker implementation. An active request is reused by a repeated enable
call with `running/WSL_INSTALLING` (30) when it has a PID, or
`running/UAC_WAITING` (30) when no PID has been recorded. Record publication retries I/O failures
up to ten times with 500 ms back-off. If replacing an elevated-owned result raises
access denied, the foreground writes a new temporary file, deletes the target
and moves the temporary file into place while holding the entry lock. The wrapper validates the attempt before installation and again before
publication. It captures native output and feature states without printing them.

Elevation outcomes:

| Result | Exit | Meaning |
| --- | --- | --- |
| `running/UAC_STARTED` | 30 | This call opened the prompt and it was accepted; poll wait-enable-wsl |
| `running/WSL_INSTALLING` | 30 | Recorded process is still running or its CIM identity is temporarily unknown |
| `running/UAC_WAITING` | 30 | No PID or final result yet; find the flashing taskbar shield and click it |
| `need-user/ADMIN_REQUIRED` | 10 | Sign in with an administrator account |
| `need-user/UAC_CANCELLED` | 10 | Win32 error 1223; record cancelled |
| `need-user/UAC_PENDING` | 10 | At least 15 minutes without completion and no elevated PID ever recorded |
| `need-user/RESTART_REQUIRED` | 10 | Current result is ok or failed (except ADDTYPE_TEMP or NATIVE_UNAVAILABLE), and CBS RebootPending exists or a feature is EnablePending |
| `fail/WSL_INSTALL_LOST` | 20 | A recorded elevated process is gone without a final result, including before 15 minutes |
| `fail/WSL_INSTALL_FAILED` | 20 | Native installation or elevation failed |
| `fail/ADDTYPE_TEMP` | 20 | No safe compiler temporary folder is available; contact support |
| `fail/NATIVE_UNAVAILABLE` | 20 | Native helper unavailable; contact support; never retried silently |
| `fail/ATTEMPT_MISMATCH` | 20 | Request, current attempt or result disagree |
| `ok/WSL_ENABLED` | 0 | Recorded installation completed; re-check distro |

`enable-wsl` returns `fail/NATIVE_UNAVAILABLE` (20) from the `--status` check
without writing a request or opening UAC.

These foreground enable/wait calls are an explicit exception to the generic
start/wait-only exit-30 rule. `wait-enable-wsl` polls every five seconds for up to
nine minutes per call, then returns `running/WSL_INSTALLING` (30) with a PID
or `running/UAC_WAITING` (30) without one. Give this
call a 9.5-minute tool timeout. Missing or still-requested results count as no
completion. Process inspection queries Win32_Process by the saved ProcessId and
requires Name powershell.exe and CreationDate equal to the saved
`elevatedCreatedUnix`. A later process reusing the PID is not the launched process.
It does not read CommandLine. CIM query failures mean unknown, so polling
continues with WSL_INSTALLING rather than failing ENTRY_STATE. If launch-time
CIM capture failed, the creation field stays null and identity remains unknown
while that PID exists; polling never adopts a later process as the saved identity.
The elevated wrapper still has its independent 60-minute installation bound. No PID ever recorded can yield UAC_PENDING; a recorded
PID that is gone yields WSL_INSTALL_LOST. Restart decisions happen only after
an ok or failed result and use system state, never localized output.

`distro` checks everything from scratch, using native status, registry Lxss
DistributionName, State and Version values, then root reads of `/etc/os-release` and a
120-second `/bin/true` probe. Allow up to 3 x 120 seconds plus tool overhead
for `distro`. Results are `need-user/WSL_MISSING` (10),
`need-user/DISTRO_REPAIR phase=distro-install` (10) for missing registration,
`need-user/DISTRO_NOT_READY` (10) for a registered distro with Lxss State other
than 1, `need-user/DISTRO_REPAIR phase=distro-version` (10)
for WSL version other than 2, `fail/DISTRO_VERSION` (20), `need-user/DISTRO_FIRST_RUN` (10) on a
bounded first-run timeout, `fail/DISTRO_FAILED` (20) for a failed probe,
`ok/DISTRO_OK` (0), or `fail/NATIVE_UNAVAILABLE` (20) when the native helper
is unavailable for any of the three native calls. On DISTRO_REPAIR, call `start` with the named phase,
then `wait` until it finishes and rerun `distro`. The trailing ASCII `phase`
field is an explicit extension to the progress-line grammar for this result
only. Long Windows phases use the worker below.

`status` returns `ok/STATUS_EMPTY`, `STATUS_READY`, `STATUS_RUNNING`,
`STATUS_CANCELLED`, `STATUS_FAILED`, or `STATUS_ENABLED` with exit 0, based on
the pointer and phase records. It prints no paths, captured output or personal
data. A mismatched result still fails ATTEMPT_MISMATCH.

Test-only overrides require `CAMPAIGN_BOARD_TEST=1`. They are ignored otherwise:
`CAMPAIGN_BOARD_LOCALAPPDATA`, `CAMPAIGN_BOARD_CURL_EXE`,
`CAMPAIGN_BOARD_CURL_PREFIX`, the native WSL overrides,
`CAMPAIGN_BOARD_ELEVATE` (a script accepting EncodedCommand and returning a process with Id),
`CAMPAIGN_BOARD_NOW_OFFSET_S`, `CAMPAIGN_BOARD_WAIT_MS`, and
`CAMPAIGN_BOARD_PROBE_TIMEOUT_MS`. `CAMPAIGN_BOARD_REG_ROOT` names a fixture
folder containing `lxss.json` (an array of registry values), optional
`RebootPending.json` (presence denotes pending reboot), and optional
`elevated.json` (process objects with ProcessId, Name and CreationDate, or
`{"queryError":true}` to simulate CIM failure) for
process liveness, and `admin.json` (boolean administrator-token membership). The elevated fixture
reads `features.json` for feature state names, defaulting to `unknown`. Tests use fake native
programs and real ZIP bytes, and run on Windows PowerShell 5.1 and pwsh on
Windows and Linux; static checks run without PowerShell. Windows CI also checks
the real runner administrator identity and a spawned System32 powershell.exe
through CIM with CAMPAIGN_BOARD_TEST unset. It executes the literal documented
commands through both outer PowerShell shells and Git Bash (`bash -c`); an
unavailable Git Bash produces a skipped test with a recorded reason.

The following are checked only on a real Windows 11 with a tester, not covered
by CI: standard account with UAC on, and admin with UAC on (non-elevated:
enable-wsl reaches the prompt); a real Process.Start RunAs/UAC prompt (including
cancellation and hidden console behavior); real Win32_Process identity of an
elevated process from a medium-integrity caller; and an Administrators-owned elevated
`enable-wsl.json` subsequently replaced by the medium-integrity foreground via
`[IO.File]::Replace`. Also run the new body phases from both the CIM-created
worker and scheduled-task fallback context, especially login-wait and configure,
plus provision, clone and browser. Verify real `wsl -u <user> --exec`, home
resolution, login polling, stdin answer receipt and removal, package/user setup,
checkout and browser installation there. Fake WSL in CI does not prove these
worker-context operations. These checks have not been performed by the automated suite.

## Windows phase bodies

Any Windows phase that runs WSL commands may return `fail/NATIVE_UNAVAILABLE`
with exit code 20 when the compiled native helper is unavailable. Preserve this exact code from
native results and exceptions, including home lookup and file staging, rather
than reporting a phase-specific fallback or `PROTOCOL_ERROR`. This failure is
never retried silently, including during login polling, and directs the buyer
to the existing support message. `ADDTYPE_TEMP` retains its existing priority.

`Invoke-Native` and `Start-WslWindow` use `ConvertTo-WindowsArgument`, which
passes non-empty tokens matching `[A-Za-z0-9._:/=@+,-]+` unchanged. Safe tokens
must never be quoted because wsl.exe's option parser keeps quote characters;
public beta evidence run `46438256216` passed quoted `--install` options and
received exit -1 with "no installed distributions" instead of installing Ubuntu;
confirmation run `46444174507` showed unquoted `--status` exit 0, quoted
`"--status"` exit 4294967295, and the old launcher's `--status` exit -1.
Empty or unsafe arguments, including executable paths with spaces, retain the
existing CommandLineToArgvW/CRT quoting rules.

`install/windows/lib/phases.ps1` contains foreground building blocks that the
Windows background worker (see "Windows background worker") sequences. Dot-source `lib/native.ps1` and `lib/entry.ps1` first. The bodies
return exactly one object with `Status` (`ok`, `skip`, `fail`, or `need-user`),
`Code`, `ExitCode` (0, 10, or 20), and `LastLine` (the validated terminal child
line, or an empty string for locally produced results). They never print human
messages, child output, or console settings. Foreground `source` is described
below; `shortcut` and `first-start` are described in the Windows desktop section.

`install/windows/phase-test.ps1 <phase> [name]` refuses without
`CAMPAIGN_BOARD_TEST=1`. Supported phases are `linux-name`, `root-script`,
`provision`, `clone`, `network`, `ca`, `net-probe`, `claude-login`,
`login-wait`, `shortcut`, `first-start`, and the eight Linux steps below. The optional name must
match the validated saved account and is accepted only by provision, clone,
the login and desktop bodies, and Linux steps. The driver emits the catalog message and exactly one
`@@board step=<phase> status=<status> code=<CODE>` line, then exits with the
body's exit code. It does not echo the child's raw output or its action step.

`Get-PhaseLinuxName` lowercases `[Environment]::UserName` and accepts
`^[a-z_][a-z0-9_-]{0,31}$`. It rejects the root provisioner's denied names and
`systemd-` prefix, and also `ubuntu`, which the root script refuses to create.
An invalid or taken Windows name falls back to `board`, then `board2` through
`board9`. Each new candidate is checked with root `/usr/bin/getent passwd
<name>` through `Invoke-Wsl`. Exit 2 with empty stdout means absent; exit 0
requires the verified root script's `owner <name>` to report `ok/USER_OURS`.
An absent passwd entry also requires `/usr/bin/getent group <name>` to be
absent. Other results fail closed. The library never reads the ownership
record itself or silently chooses the distro's ordinary default account.
The selected name is atomically saved as `{"name":"..."}` in
`%LOCALAPPDATA%\CampaignBoard\linux-user.json`. Invalid saved names trigger
selection again. Provision checks saved names with `user`; clone and every
Linux step install the verified root script and require `owner` to report
`ok/USER_OURS` before any user command. During clone and Linux steps, owner
timeouts and `ROOT_BUSY` map to `fail/ROOT_WAIT` (20), with a Hebrew message
saying the computer is busy with the previous step, wait and paste the
sentence again. Ordinary `STEP_TIMEOUT` results retain the message that the
step took too long, retry and contact support if it repeats. Exhaustion is
`need-user/LINUX_NAME_TAKEN` (10).

`Install-PhaseRootScript` resolves the verified release through `current.json`
and `releases/<commit>`, requires a valid `manifestSha256` and checks the exact
manifest bytes against it before accepting any digest. Missing legacy fields
return `need-user/BOOT_RERUN`; malformed state or changed manifest bytes return
`fail/ENTRY_STATE`. It then checks the manifest commit header and the SHA-256 of
`install/wsl/root-provision.sh`, and streams those same verified bytes through
root `/usr/bin/install -m 0700 -o root -g root /dev/stdin
/root/campaign-board-provision.sh`. It then requires root
`/usr/bin/sha256sum /root/campaign-board-provision.sh` to return that digest.
A missing or changed file or mismatching read-back is `ROOT_SCRIPT_MISMATCH`.
These operations each have a five-minute timeout. Manifest filenames are
relative to the extracted release root; `campaign-council/` is only the ZIP
entry prefix, already removed by bootstrap.

`Invoke-PhaseProvision [name]` installs that verified script, then runs
`packages`, `user <name>`, and `wslconf <name>` in that order. Each uses exactly:

```text
wsl.exe -d Ubuntu-24.04 -u root --exec /usr/bin/env -i /usr/bin/bash -p /root/campaign-board-provision.sh <action> [name]
```

Packages have 30 minutes; user and wslconf each have five minutes. Any timeout
is `fail/PROVISION_TIMEOUT` (20). Each action must end with its own
`root-<action>` result line. A non-ok/non-skip result stops the sequence and
passes through its code, except `user` returning `USER_NOT_OURS` or
`USER_CONFLICT`: clear linux-user.json, exclude that candidate, and select and
retry the next name in the same call. Only `ok/USER_CREATED` or
`skip/USER_PRESENT` authorizes wslconf. Success returns the last action's result, including
its `LastLine`. Nothing terminates the distro.

`board.ps1 source <owner/repo> <sha>` validates the repository with
`^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$` and the commit with
`^[0-9a-f]{40}$`, then atomically saves `{"repository":"...","commit":"..."}`
in `%LOCALAPPDATA%\CampaignBoard\source.json`. It returns `ok/SOURCE_SAVED`
(0), or `fail/USAGE` (20) for bad source arguments. The repository and commit
come from the instruction sentence's raw URL, like the Mac bootstrap inputs.
The ZIP describes commit X; the instructions may be commit Y, whose permitted
differences are the instruction file and the generated checks. No file in X
needs to predict Y's hash.

`Invoke-PhaseClone [name]` returns `need-user/SOURCE_MISSING` (10) before any
WSL call when source.json is missing or invalid. It verifies the release's
clone script against the authenticated manifest, rechecks account ownership,
and resolves the home using `Resolve-WslHome` (root getent). Both the Windows
phase and clone.sh strip one trailing slash before building the stage prefix
and refuse `/` itself as `HOME_INVALID`. As the user it
creates a fresh private stage with `/usr/bin/mktemp -d
<home>/.campaign-board-stage-XXXXXXXX`. The returned single line must be exactly
that home prefix followed by eight ASCII alphanumeric characters. For each of
clone.sh and MANIFEST.sha256, the shared `Copy-WslUserBytes` helper creates an
empty target with `/usr/bin/install -m 0600 /dev/null <stage>/<file>`, fills it
from inherited fd 0 with `/usr/bin/dd of=<stage>/<file> conv=notrunc,nocreat
status=none` and the verified bytes on stdin, then checks
`/usr/bin/sha256sum <stage>/<file>`. The output must equal the lowercase SHA-256
of those bytes, two spaces and the target path, with only an optional trailing
LF or CRLF. Run 46452916800 showed that WSL's stdin relay pipe is root-owned mode
0600, so an ordinary user cannot reopen /dev/stdin but can read fd 0.
Any native Code, nonzero exit, timeout, truncated read-back, hash mismatch or
error thrown inside the helper returns `CLONE_STAGE_FAILED`; each staging call
and home lookup retains its two-minute bound through `Get-PhaseTimeout`. User calls have `--cd <home>`. Launch is
`/usr/bin/bash --norc <stage>/clone.sh <owner/repo> <Y-sha> <X-sha>`.
X comes from the authenticated manifest header. The outer call is bounded to
15 minutes, allowing a combined 540-second network budget plus checkout and
verification. Outer timeouts are `STEP_TIMEOUT`. The clone script requires a
real stage directory owned by its uid with mode 0700 and removes it on exit.

The fixed clone script refuses root and resolves the home with
`getent passwd "$(id -un)"`, never the shell home variable. Its isolated system
Python supervisor uses only standard-library modules already installed by the
root packages action. Git receives a fresh environment with
`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_NO_REPLACE_OBJECTS=1`, `GIT_OPTIONAL_LOCKS=0`,
`GIT_ASKPASS=/usr/bin/false`, `GIT_ATTR_NOSYSTEM=1`, disabled prompts, and
`GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt`. Every Git call supplies
`-c protocol.allow=never -c protocol.https.allow=always
-c protocol.file.allow=never`, `core.askPass=/usr/bin/false`,
`core.fsmonitor=false`, `core.hooksPath=/dev/null`, and disabled credential
helpers, templates, global attributes, global ignore rules, and automatic newline conversion.

Before creating a checkout, the clone script removes real uid-owned
`.campaign-board-clone-*` and `.campaign-board-stage-*` directories older than
30 minutes, excluding its current stage. A fresh temporary repository fetches
both X and Y by full commit id at depth one with no tags. The staged manifest
header must equal X; parsing splits only on LF, strips one trailing CR per
line, and permits one final empty element. Every manifest record must match
X's regular blob's SHA-256. Every unlisted X file must be export-ignored by
X's own attributes, evaluated using X's index (`check-attr --cached`, equivalent
to `--source X`, including ancestor directories). All trees refuse symlinks
and submodules. `diff-tree -r --no-renames X Y` permits changes only to
`INSTALL-WITH-CLAUDE.md`, `install/check/check-mac.sh`, and
`install/check/check-windows.ps1`, with regular file modes. Other content,
addition, deletion, or mode changes return `CLONE_MISMATCH`.

After detached checkout of Y, every tracked working file must match Y's blob
and executable bit (100755 iff any executable bit is set). Success publishes
by atomic exclusive rename to `<home>/campaign-board`, returning `CLONE_OK`.
An existing path is never replaced, even if it appears during publication.
No Git command ever runs inside an existing folder or loads its .git/config.
Plain-file checks require a real .git directory, a plain regular HEAD containing
exactly Y plus LF, and a regular .git/config byte-equal to the freshly verified
temporary checkout's config. Both use the same isolated git init and checkout;
no checkout-specific config paths or additional normalization are needed, and
no config-key allowlist is used. This byte comparison fails closed with
`CLONE_FOLDER_EXISTS` if a Git upgrade changes init defaults between runs,
even for an otherwise good checkout. Require a real .git/objects directory
and either a regular loose HEAD commit object at `.git/objects/<prefix>/<suffix>`
(the first two SHA characters, then the remaining characters) or any regular
`.git/objects/pack/*.idx` file. This is only a plain-file presence check: pack indexes are not parsed,
so an index does not prove HEAD membership or object integrity. Refuse
.git/commondir, .git/objects/info/alternates, .git/info/attributes, linked metadata
directories, and any .git/hooks entry other than a regular file ending in
.sample. Every tracked file must have real directory components and identical
bytes and executable bit to the verified temporary checkout. Extra paths are
accepted only when the temporary checkout's tracked ignore rules match them.
One long-lived `git check-ignore --no-index --verbose --non-matching --stdin -z`
process answers each path, with flushing enabled. A directory is queried with
a trailing slash, which gives Git its directory type; the last matching rule
decides, so any negation means the walk descends. The walk prunes a directory
only when that rule names it literally, without wildcard characters (such as
`/node_modules`, `node_modules` or `node_modules/`): Git then excludes the
directory itself and no child can be re-included. Wildcard rules such as
`node_modules/*`, `.yarn/*` or `build*/` never prune; the walk descends and
checks every child, because such rules can be followed by re-inclusions. The
walk has a 120-second limit, including ignore queries. Pass returns
`skip/CLONE_PRESENT`; failure returns `need-user/CLONE_FOLDER_EXISTS` (10).
The existing folder is untouched and the temporary checkout is removed in
both cases. Network timeouts return `CLONE_TIMEOUT`; child sessions are
cleaned up before return. Windows folder conflicts and root-account errors
direct the buyer to support through Windows-specific catalog messages.

`Invoke-PhaseLinuxStep <step> [name]` resolves the saved account's home through
getent, then calls `Invoke-Wsl -User <name> -Home <home>` with these arguments:

```text
/usr/bin/bash --norc <home>/campaign-board/board.sh run <step>
```

| Step | Timeout |
| --- | --- |
| node, python | 15 minutes |
| claude-install | 20 minutes |
| deps, browser, configure | 30 minutes |
| doctor | 5 minutes |
| claude-status | 2 minutes |

The public foreground `board.ps1 answers-ready [--replace]` checks the fixed
Windows state-root answers.json without reading or printing its contents.
A regular file yields `ok/ANSWERS_PRESENT` (0). With --replace it deletes only
that regular file and returns `need-user/ANSWERS_NONE` (10), also when absent.
Directories, device files, reparse points and I/O errors fail with ENTRY_STATE;
other arguments use USAGE. Replacement and configure's read/receipt/delete
share one exclusive state-root answers.lock, waiting at most one second for it.
Contention returns `need-user/ANSWERS_BUSY` (10) with a plain Hebrew retry line.
The lock is released before the Linux configure body, including on failure.

Without --replace, absent Windows answers trigger one bounded (90 second)
Linux readiness probe as the saved, verified owned user using Invoke-Wsl and
resolved home. Ownership uses the existing root owner check without installing
or provisioning anything. ROOT_WAIT from that owner check maps to
`need-user/ROOT_WAIT` (10): wait and retry answers-ready, like ANSWERS_BUSY.
Linux inbox answers yield `ok/ANSWERS_RETAINED`;
otherwise .env.local plus the existing configure-present --read-only check must succeed for
`ok/CONFIGURE_READY`. Its busy result stays `need-user/CONFIGURE_BUSY`; timeout
fails STEP_TIMEOUT, never ANSWERS_NONE. Otherwise return need-user/ANSWERS_NONE.
The read-only check opens the existing configuration lock without creating it
or changing permissions, validates the same profile, and leaves staging links
and incomplete markers for the later configure call to recover.
Step 8 runs configure without asking on ANSWERS_RETAINED or CONFIGURE_READY;
CONFIGURE_PRESENT advances. Only ANSWERS_PRESENT asks keep or replace, with
consent before replacement. On ANSWERS_NONE ask the two business questions and
obtain consent before Write and configure. Keeping answers requires consent.
On ANSWERS_BUSY or CONFIGURE_BUSY, wait a minute and rerun step 8 from answers-ready.

Before configure, an existing regular, non-reparse Windows `answers.json` is
read as bytes and sent only on stdin via `Send-WslInput -Kind answers` (two
minutes). Its receive result must validate as RECEIVE_OK; failure preserves the
Windows file. After receipt, open once with FileMode.Open semantics, read plus
DELETE access, and FileShare.Read only (no sharing of writes or deletion).
Reject non-disk files, directories, devices and reparse points using that
opened handle. Hash bytes from its FileStream and compare SHA-256 with the
exact bytes sent and acknowledged by RECEIVE_OK. Only a matching digest permits
SetFileInformationByHandle(FileDispositionInfo, DeleteFile = true) on that same
handle; closing it completes deletion. Never delete answers by path. A writer's
sharing violation, changed digest, missing or unsafe file, or any error leaves
the file alone. Writes, renames and replacement cannot occur while this handle
is held. A test-only after-hash hook is gated on CAMPAIGN_BOARD_TEST=1.
Buyer-approved --replace uses the same regular-file handle validation and
disposition without a digest comparison. Linux owns the received copy for
configuration and retries.
The Windows file is UTF-8 JSON with exactly `{"name":"<business name>","fact":"<one true sentence>"}`.
Name is 1-80 characters and fact 1-400, both nonblank single-line strings
without control or direction-changing characters. Use the Write tool, never
shell interpolation. Buyer answers never enter command arguments. Linux step timeouts return
`fail/STEP_TIMEOUT` (20).

Invoke-Native reports boolean `StdoutTruncated` and `StderrTruncated` flags.
Truncated stdout fails closed with `PROTOCOL_ERROR` before phase parsing.
The UTF-8 decoder always flushes at EOF, even after the 65,536-byte input cap
is exhausted. Flushed characters at an exhausted cap, leftover input beyond
the cap, or decoded text exceeding the output byte cap mark the stream
truncated. A valid terminal line followed by an incomplete UTF-8 byte at
exactly 65,536 bytes cannot be accepted as success.
Terminal parsing is case-sensitive and anchored to the entire last non-empty
stdout line. It permits only `@@board step=<step> status=<status> code=<CODE>`
with single spaces, the documented step/code alphabets, and no attempt or
extra fields. Earlier root start notices are allowed. The step must match the
requested Linux step, root action, clone, or receive respectively. Exit 0 must
agree with ok/skip, 10 with need-user, and 20 with fail. Garbage, a wrong step,
trailing non-empty output, or exit/status disagreement is `PROTOCOL_ERROR`.
The Linux lock response `running/STEP_BUSY` with exit 30 is the sole special
case: the body returns `need-user/STEP_BUSY` with exit 10 and retains the raw
valid line in `LastLine`, so a caller can retry after the active step finishes.

The native test overrides remain gated by `CAMPAIGN_BOARD_TEST=1`.
Additional Windows test hooks are `CAMPAIGN_BOARD_WINDOWS_NAME` and
`CAMPAIGN_BOARD_PHASE_TIMEOUT_MS` (a positive integer that only shortens the
normal timeout). Clone test hooks are `CAMPAIGN_BOARD_CLONE_HOME` (an absolute
home), `CAMPAIGN_BOARD_CLONE_URL` (only a file URL),
`CAMPAIGN_BOARD_CLONE_ID` (an absolute identity fixture), and
`CAMPAIGN_BOARD_PYTHON` (an absolute interpreter). Clone refuses these hooks
without test mode. Only the gated file URL hook adds
`-c protocol.file.allow=always`; production never allows file transport.
The real UID root check cannot be overridden. The test driver, phase library,
and clone script are required release files and package fixtures.

## Mac stop, support and uninstall

`board.sh stop [--force]`, `board.sh support-bundle [--reveal]`, and
`board.sh uninstall [--yes]` are foreground commands.
They refuse root, render only catalog messages, then emit exactly one progress
line. They return 0 (`ok`/`skip`), 10 (`need-user`), or 20 (`fail`). Invalid
arguments and library/I/O errors become `PROTOCOL_ERROR`. They do not write
completed install steps or recreate state after removal.

The Terminal launcher atomically publishes mode 600 `server.json` in the state
folder after starting the server. Its fields are `pid`, `started` (the exact
`cb_proc_started` identity), `port`, and `boardRoot`. `server.lock` serializes
launcher publication and stop; the server does not inherit this descriptor.
The server lock covers only record checks and spawn/publication. A separate
`starting.lock` prevents duplicate launches during the doctor. A second launcher
renders `launcher.already_starting` until the recorded server answers HTTP 200,
then opens its port and renders `launcher.already_open`. The exit trap removes only its own record and
cleans up caffeinate. Records never authorize group signals.
The launcher releases starting.lock (fd 3) before server.lock (fd 6) after server
publication, so an updater cannot stop a published server while its launcher
still holds the startup reservation.

Stop removes an unchanged stale record and returns `skip/STOP_NOT_RUNNING`.
For a live server, pinned Node parses the recorded board root's `.env.local` as data through `finish.mjs`,
then inspects at most 500 entries in the data folder's `runs` directory. Each
`run.json` is capped at 2 MiB; unreadable, corrupt and oversized files are
ignored. A stage with `status=running` returns `need-user/STOP_RUN_ACTIVE`.
No run names or content are printed. `--force` bypasses this guard. Stop checks
the exact process start identity before sending TERM to that single PID, polls
for at most 15 seconds, and rechecks identity before KILL if necessary. An
unreadable identity never authorizes a signal. Each liveness check re-checks an
alive process with an unreadable start time for two to three seconds, with at
most 20 sleeps of 0.1 seconds as a backstop, and checks liveness once more at
the limit. A gone or zombie process, or a different
start time, is not live; only a process still alive with an unreadable identity
after that bound returns `PROTOCOL_ERROR`. After KILL, stop checks that the
recorded loopback port is free using a loopback connection probe bounded by a
five-second alarm. A timeout returns unknown (exit 2), never free. A closed
connection in TIME_WAIT does not imply a live server. An occupied port returns `fail/STOP_PORT_BUSY`
and retains the record; a failed probe returns `PROTOCOL_ERROR`. Server-lock
timeout returns `need-user/STOP_BUSY`. Success is `ok/STOP_OK`.

Support writes `support/board-support-YYYYMMDD-HHMMSS.txt` atomically, with
folder mode 700 and file mode 600. Only these `key=value` fields are allowed:

- `format=1`, `macos`, `chip`, `ram_gb`, `disk_free_gb`.
- `version.node`, `version.uv`, `version.python`, `version.claude`.
- `release_commit`, `completed.<step>=<UTC date>`.
- `phase.<step>.status`, `phase.<step>.code`.
- `doctor.<id>=pass|warn|fail`.

Values failing their field's validation become `unknown`. Step and code names
use the protocol regexes; doctor ids match `[a-z0-9-]{1,40}`. Version values
contain only two to four numeric components. Claude uses the first version token
and uv the second. The saved Claude path is decoded as literal Bash quoting,
then checked with the shared path validator; it is never evaluated as shell. Doctor runs with `--json` and a
90-second deadline; version calls have 10-second deadlines. Messages, details,
attempt ids, paths, environment values, logs and authentication information
are excluded. `support.saved name=<filename>` tells the buyer where to find
and send the file; the result is `ok/SUPPORT_OK`. `--reveal` bounds Finder's
`open -R` call to 10 seconds and ignores its failure.

When Node is missing or broken, Bash and system Perl produce a reduced report
with only format, macOS, chip, RAM, disk and validated phase status/code fields.
The same private file modes and atomic publication apply.

Uninstall without `--yes` performs no filesystem writes. It lists the fixed
catalog descriptions of eligible installation items using the same predicates
as deletion, separately explains that
the board and business data are kept, and returns `need-user/UNINSTALL_CONFIRM`.
A live recorded server returns `UNINSTALL_SERVER_RUNNING`; a held step lock
returns `UNINSTALL_BUSY`. The command uses `cb_lock_probe` and independently
reserves existing step locks while removing files. Every state-writing command
(`start`, `wait`, `status`, `launcher`, `doctor`, `first-start`, the `claude-*`
commands, `stop`, and `support-bundle`) holds the shared maintenance gate through
its final write. Startup holds it through worker acknowledgement; removal holds it
exclusive through completion. Both first lock the stable account-home directory
inode, so a start cannot recreate the gate while state is being removed.
A state-writing command during removal returns `need-user/UNINSTALL_IN_PROGRESS`.
A busy maintenance or server lock returns `need-user/UNINSTALL_BUSY`.
Outside test mode, both entry points require exactly the account database home
plus `/.campaign-board`. A symlinked or unowned state root returns
`fail/UNINSTALL_UNSAFE`. Root is rejected before any library is loaded.

With `--yes`, removal proceeds in this order:

1. Loaded `il.campaign-board.*` jobs identified by the exact Label in an owned
   state `launchd/*.plist`, using `launchctl list <label>` and exact-label bootout.
2. Desktop/home launchers only when owned regular files match their recorded
   SHA-256 in `launchers.sha256`, or the current template's entire fixed body
   for older installations without a hash. Replaced files are kept.
3. The account home's `.campaign-council-venv` only with its Python success marker.
4. Only browser revision folders recorded as newly created by the browser step.
5. Only these fixed state entries: `tools`, `cache`, `logs`, `phases`, `launchd`,
   `support`, `ca`, `inbox`, `env`, `answers.json`, `checkout-verified`,
   `clt-requested`, `login.command`, `launcher.path`, `env.lock`,
   `INSTALL-WITH-CLAUDE.md`, `check-mac.sh`,
   `install-state.lock`, `server.json`, `server.lock`, `starting.lock`, `update-start.lock`,
   `maintenance.lock`, `install-state.json`, `update.pending-pin`, `browser-cache.json`, and
   `launchers.sha256`. The inventory follows the tool, browser and CLT steps,
   protocol and completion records, CA export, answer receiver, server,
   support report, verified bootstrap downloads, Claude login and launcher writers.
   Abandoned files matching
   `\A\.(download|clt|env|login|doctor|launcher|launchers|marker|install-state|ops|pin)\.[A-Za-z0-9_]{6}\z`
   are removed only when owned, regular and single-linked, checked again at removal.
   Owned directories matching `\A\.inspection\.[A-Za-z0-9_]{6}\z` or `\A\.update-pin\.[A-Za-z0-9]{8}\z` are removed
   through the same directory handles, owner checks and device checks as other
   owned state directories. Unknown entries and other temporary directories are
   kept as buyer files.
6. `rmdir` the state directory only if empty. It is never recursively removed.
   Otherwise report `uninstall.kept item=state` and `UNINSTALL_PARTIAL`.

The board and business data are never removal targets. Every target is protected
against the board root and all values of
`CAMPAIGN_COUNCIL_DATA_DIR`, `CAMPAIGN_COUNCIL_CLIENT_PROFILE` (its parent folder),
`RUNS_DIR_OVERRIDE`, `RUNS_LEGACY_DIR_OVERRIDE`, `LANDING_PAGES_DIR`,
`CAMPAIGN_COUNCIL_CHROME_PROFILE_DIR`, and `CAMPAIGN_COUNCIL_MOCKUP_CACHE_DIR`.
Values inherited from the process environment are protected and validated too.
System Perl reads `.env.development.local`, `.env.local`, `.env.development`,
and `.env` in Next development precedence. It conservatively protects shadowed
values too because those folders may already contain business data. No Node
runtime is used for uninstall configuration parsing.
`NODE_ENV=test` refuses with `fail/UNINSTALL_UNSAFE` because Next would load
different environment files.

Protection does not depend on parsing alone. Each whole file, including comments,
must be valid UTF-8 and have no control or Unicode
whitespace characters except space, TAB, LF and CR. U+FEFF is also refused.
Path tokens anywhere in the text, including comments, are protected as written
and with trailing slashes removed. Tokens split on ASCII whitespace and
double quotes, single quotes, backticks, equals, colon, hash, comma and semicolon.
Every token beginning with `/` is protected. `$`, backslash and tokens beginning
with `~` refuse the whole uninstall, except on whole-line comments whose first
non-blank character is `#` and which lie outside every mirrored assignment span.
On these comments, `~` tokens are skipped while `/` tokens remain protected.
Inherited values have no comment exception.

The parser mirrors the pinned `@next/env` assignment expression on the original
text, including exports, quotes, spaced equals and colon syntax, with ASCII key
characters and explicit whitespace. Comment-looking lines inside quoted values
are never blanked before parsing. Spans of all matches, including unrelated keys,
are recorded before checking for exempt comments. Non-ASCII assignment names are refused.
A named storage setting that does not parse, or a nonempty storage value with
controls, leading/trailing whitespace after unquoting, or a relative path,
refuses the whole uninstall with `fail/UNINSTALL_UNSAFE`.
Spaces following an assignment operator are syntax.

Overlap is checked by device and inode: the protected path's nearest existing
ancestor chain must not contain the target, and the target's ancestor chain must
not contain an existing protected path. A second conservative lexical check uses
NFD, case folding and whitespace trimming. An overlapping target is kept whole,
produces `uninstall.kept item=<fixed-id>`, and makes the result
`need-user/UNINSTALL_PARTIAL`, never `ops.uninstalled`.

Retries run the same `board.sh uninstall --yes` from the retained checkout.
Ownership records are kept on partial removal so the next run can check them
again. A partial removal retains state even when empty so the same command
can retry. No copied executable or saved selection is used. The final catalog line
explains that campaign-board in the home folder and the business clients folder
remain, and the buyer may move them to the Trash in Finder and restore them.

The browser step maintains `browser-cache.json` in state. Entries have a fixed
revision `name` and Boolean `preexisting`. It snapshots dry-run locations before
installing and preserves earlier ownership records across retries. Preexisting
folders and folders with no record are kept, including older installations.
Only direct Chromium, headless Chromium and ffmpeg revision folders are eligible.

Removal starts from the account home, outside all targets. It opens every
parent component with `O_NOFOLLOW|O_DIRECTORY`, verifies ownership and device/inode,
and changes directory through handles. Entries are removed relative to those
handles. Files (including read-only Git objects) and descendant symlinks are
unlinked only when owned; directories must be owned and on the target device.
A foreign-owned child or a child on another device is kept while siblings are
processed. Only directories inside the target gain owner-write permission if
needed. A non-writable target parent keeps the item without changing that parent.
Launcher hash evidence and venv marker checks stay bound to the validated inode.
Ancestor or target replacements are kept, without following their links.
Kept items render `uninstall.kept item=<fixed-id>`. Claude CLI and its login,
Command Line Tools, shell startup files, `.npm`, and unrelated files are kept.
Uninstall needs only Bash, Perl and system tools, even with missing/broken Node.
Any requested or eligible item kept, or any failure removing state,
returns `need-user/UNINSTALL_PARTIAL` (helper exit 6, command exit 10), with kept
notes and a catalog instruction to repeat the same request. It never prints the
uninstalled message. Complete removal returns `ok/UNINSTALL_OK`; a repeat with no state is
`skip/UNINSTALL_NOTHING`. Only `--yes` is accepted; the board and business folders always remain.

## Mac release update

`board.sh start update`, `board.sh wait update`, and `board.sh status update`
use the worker protocol. Repeat `wait` on exit 30. The update worker only moves
the checkout; Claude runs the remaining setup steps after success.

Before creating state or reading saved settings, the update takes
`cb_maintenance_lock shared` and holds it through checkout, release recording,
and its final result. This matches the shared gate held by `start`, `wait`, and
`status`, so those commands can coexist. Uninstall takes the gate exclusively,
so an update during removal returns `need-user/UNINSTALL_IN_PROGRESS`, and
uninstall during update returns `need-user/UNINSTALL_BUSY`. The stable
account-home lock also prevents recreating state after removal unlinks the
maintenance lock. The worker's step lock protects terminal phase publication.

Before preflight, the update worker takes `<state>/update-start.lock`
exclusively and nonblocking on fd 3 and holds it until the update ends.
A held reservation returns `need-user/UPDATE_BUSY` with exit 10.

1. Require the board root itself to be a Git checkout. Before status, fetch or
   checkout, list local configuration with
   `git config --local --no-includes --name-only --list`. When
   `extensions.worktreeConfig` is enabled, also list
   `git config --worktree --no-includes --name-only --list` before deciding.
   Allow only `core.repositoryformatversion`, `core.filemode`, `core.bare`,
   `core.logallrefupdates`, `core.ignorecase`, `core.precomposeunicode`,
   `extensions.objectformat`, `remote.origin.url`, `remote.origin.fetch`,
   and `branch.<name>.remote` or `branch.<name>.merge`. Any other key, including
   includes and the worktreeConfig extension itself, returns
   `need-user/UPDATE_GIT_CONFIG`. This strict policy rejects configuration that
   could run commands or override network protections.
   If present, `remote.origin.fetch` must have exactly one value,
   `+refs/heads/*:refs/remotes/origin/*`; any other or repeated value also
   returns `need-user/UPDATE_GIT_CONFIG`.
2. Require exactly one origin URL matching
   `^https://github\.com/<owner>/<repo>(\.git)?$`.
   Owner and repository match `[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}`;
   repository names `.` and `..` are refused, including before a `.git` suffix.
   Reject invalid origins with `fail/UPDATE_NOT_A_RELEASE`. No network operation
   precedes configuration and origin validation.
3. Inspect `git status --porcelain --untracked-files=no`. Tracked changes return
   `need-user/UPDATE_LOCAL_CHANGES` with `update.changes count=<number>` only.
   Never reset, stash, or overwrite those changes. Untracked files are kept;
   checkout also refuses collisions with ignored files. The board stays open.
4. Fetch `--no-tags --prune --refmap= origin
   '+refs/tags/mac-v*:refs/campaign-board/release/mac-v*'`, bounded to 300 seconds.
   The empty refmap suppresses configured opportunistic mappings, keeping
   fetched refs inside `refs/campaign-board/release/`.
   Git runs via `/usr/bin/env -i` with a system PATH, account HOME, TMPDIR,
   LANG=C, CURL_SSL_BACKEND=secure-transport, GIT_NO_REPLACE_OBJECTS=1, and saved
   CA variables from `<state>/env`. Inherited Git configuration variables are
   dropped; system and global Git config are disabled. Every Git call uses
   `--no-replace-objects`, closes fds 3, 4, 5 and 6, and sets
   `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.askPass=`,
   `core.alternateRefsCommand=`, `core.attributesFile=/dev/null`,
   `protocol.allow=never`, `protocol.https.allow=always`, `credential.helper=`,
   `fetch.fsckObjects=true`, `http.sslVerify=true`, `http.proxy=`,
   `http.curloptResolve=`, `http.followRedirects=false`, `maintenance.auto=false`,
   and `gc.auto=0`. Fetch failure returns `fail/UPDATE_FETCH_FAILED` with the
   board still open. Diagnostics stay in private logs.
5. Use `for-each-ref` exclusively within `refs/campaign-board/release/` to select
   the highest numeric `mac-v<major>.<minor>.<patch>` release and the highest
   current release pointing at HEAD. Each component must match
   `(0|[1-9][0-9]*)`; other lanes, suffixes and leading zeros are ignored.
   Local tags and shadowing short refs cannot influence either comparison.
   No newer release returns `skip/UPDATE_CURRENT` with the board untouched.
   Resolve the fully qualified target ref once to a commit SHA. Always require
   `merge-base --is-ancestor HEAD <target>`, whether HEAD has a release tag or
   not. A non-descendant target returns `need-user/UPDATE_NOT_DESCENDANT` with
   exit 10 and a Hebrew line explaining that the update is unavailable from
   this version and to contact support. Refuse before stopping the board or
   creating a journal; the running board and current checkout stay untouched.
   Recovery enforces the same ancestry rule for the journal's S and T.
6. Probe every other phase lock, as uninstall does. A held lock returns
   `need-user/UPDATE_BUSY` before stopping the board. For other steps,
   `board.sh start` takes a nonblocking shared reservation on
   `<state>/update-start.lock` until the worker holds its own phase lock. An update
   holding that lock exclusively makes those starts return
   `need-user/UPDATE_BUSY`; the reservation also closes the startup race.
   `phases/update.lock` is solely the update worker's own phase lock.
7. Only now call the final stop package's `cb_stop` in the update shell,
   retaining its server lock through checkout and release recording. Its
   active-run scan returns `need-user/UPDATE_RUN_ACTIVE` for a verified live
   server with an active run. An idle server receives TERM to its verified
   individual PID; the shared stop helper waits up to 15 seconds, rechecks
   identity before KILL if needed, then uses `ops.pl port-free` with its
   five-second bound. A busy server lock or occupied port returns
   `fail/UPDATE_STOP_FAILED`; an unknown identity or failed port probe returns
   `fail/PROTOCOL_ERROR`. There is no force bypass. After stopping, save
   `update.stopped` so Claude explains that the board will reopen at the end.
   Stale records authorize no signal and are removed only if unchanged.
   Update contains no separate stop loop or socket probe.
   After `cb_stop` returns with the server lock held, independently open and
   probe `<state>/starting.lock` with `LOCK_EX|LOCK_NB`. A held startup lock
   means a launcher is in its doctor window and returns `need-user/UPDATE_BUSY`.
8. Recheck tracked changes under the server lock. Read T's guide and bootstrap
   with hardened `git show T:<path>` into a fresh owned mode 700
   `.update-pin.XXXXXXXX` folder. T's bootstrap `save-instructions-local <guide>
   <bootstrap>` uses the same normalized guide and bootstrap byte hash checks as
   save-instructions, without curl or network. It requires owned regular single-link
   inputs in that private folder and writes a mode 600 `saved.md` there. The
   repository comes from the old saved guide's block, never the origin or marker.
   Require the old guide's "Interrupted update recovery" heading and reject
   pending lines without a journal. Atomically record `update.pending-pin` and
   add `pending-sha` and
   `pending-bootstrap-sha256` to the old saved guide's own block, leaving its
   primary sha S. Only now check out T detached and verify HEAD and cleanliness.
   The publication gate is the published commit's own bootstrap reuse
   verification, exactly as a resumed conversation runs it. Re-read T's two
   objects and repeat `save-instructions-local` verification after checkout.
   Run that freshly verified T bootstrap with `<repo> <T> clone` against the
   real account's board folder, using `env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin`
   and closing inherited descriptors 3 through 6. Test overrides are passed
   only under `CAMPAIGN_BOARD_TEST=1`. Require exit zero and exactly one final
   protocol line equal to `@@board step=bootstrap-clone status=skip code=CLONE_PRESENT`.
   Every other result, including CLONE_FOLDER_EXISTS, CLONE_FAILED and
   CLT_MISSING, fails verification. The existing-target branch only invokes
   bounded `cb_clean_head` verification and emits results; it does not fetch
   or alter the checkout. This gate is required before publication and journal
   cleanup on both forward and rollback paths.
   Atomically publish the prepared T guide, then record the release, clear the
   journal, and report success. All guide writes open an owned real private state
   directory and use mode 600 temporary files, refusing any destination except
   an absent or owned regular single-link file. Flush and sync temporary files
   before rename, and sync their directory where supported. Helpers are loaded
   before checkout. A cleanup failure after successful recording is logged and
   still reports UPDATE_OK with update.version and update.next.
   A pin/guide failure returns `fail/UPDATE_PIN_FAILED` with a catalog line;
   checkout or release-recording failure returns `fail/UPDATE_CHECKOUT_FAILED`.
   Before rollback, republish the validated two-pin recovery guide. Roll back to S
   without force. Stage S's bootstrap with hardened
   `git show S:install/mac/bootstrap.sh` in a fresh private pin folder and
   require its SHA-256 to equal the bootstrap hash in the old saved guide's
   block. Run that bootstrap with `<repo> <S> clone` through the same gate.
   Retry the S gate exactly once only when its first answer is CLONE_FAILED,
   including the 120-second clean-head bound timeout (reported as CLONE_FAILED
   by the bootstrap). Do not retry any other answer. Keep both pins and the
   journal until the gate passes; a second failure remains incomplete rollback.
   Only verified bootstrap bytes and CLONE_PRESENT for S permit restoring
   the byte-identical old saved guide and clearing
   the journal. Release state remains unchanged on these failures. If rollback
   checkout or verification fails, keep the two-pin recovery guide and journal,
   log the failure, and return `fail/UPDATE_ROLLBACK_INCOMPLETE` with exit 20.
   Its Hebrew line tells the buyer to stop and contact support without renaming
   the folder. Never claim UPDATE_OK.

   A `prepare` failure after the journal is published keeps the journal and
   staging folder for verified recovery and leaves HEAD and the saved guide at S;
   the next run republishes both pins before any checkout.

   Crash recovery: before journal publication HEAD and the saved pin are S.
   Between journal and recovery-guide publication they still name S; a resumed
   update publishes both pins before checkout. After recovery-guide publication,
   the saved primary pin is still S and its recovery coordinates permit trying
   T then S without renaming the folder.
   Between checkout and final publication HEAD is T and the recovery block still
   names both pins. After publication both HEAD and the guide name T; the journal
   may remain until release recording finishes. A rerun of start/wait update
   processes that journal before fetching or returning UPDATE_CURRENT, verifies
   that `refs/campaign-board/release/<tag>^{commit}` equals the journal target and
   that S is an ancestor of T. Failure leaves HEAD and the guide unchanged and
   returns UPDATE_PIN_FAILED. If HEAD already equals T and install-state records
   T for this checkout, recovery preserves that completed release: keep its
   current guide, repeat staging and T's bootstrap gate, then retry publication
   and recording without a checkout or a two-pin publication.
   Any later failure keeps HEAD and the guide at T, returns the corresponding
   failure code, and leaves the journal for the next run. It never rolls back
   a release already recorded at T. Otherwise, before every checkout using an existing journal,
   idempotently republish its validated two-pin guide, including when interrupted
   between journal and guide publication or after restoring S's guide but before
   journal cleanup. Recovery verifies the checkout and target guide again,
   publishes T, records its release, and clears the journal. The journal preserves `update.stopped` for the new attempt.
   A new conversation follows the saved guide's Interrupted
   update recovery section: verify the explicit pending pin with its pinned
   bootstrap, fall back to the explicit S pin if needed, then rerun update.
   Defer save-instructions during this recovery so neither pin is erased.
   Bootstrap never reads the journal, install-state.json or checkout content as
   authority for a pin. No pre-verification checkout command is permitted.
   A kill during rollback is handled by the same two-pin recovery. A crash inside
   git checkout itself can leave HEAD at S with tracked files partly at T. Neither
   pin verifies in that case: the saved guide sends the buyer to support without
   renaming the folder, and a rerun returns UPDATE_LOCAL_CHANGES. Abandoned
   staging directories contain only installation files and are uninstall targets.
9. Success returns `ok/UPDATE_OK` with `update.version name=<tag>` and
   `update.next`. Claude then runs `start/wait deps`, `start/wait python`,
   `start/wait browser`, and `doctor`, in that order. These existing steps use
   their completion markers to skip unchanged dependencies. If `update.stopped`
   was reported, run `first-start` after the checks pass. On `UPDATE_CURRENT`,
   follow the same dependency and doctor checks; the updater has left the board
   untouched, so there is no stopped board to reopen. Configuration, origin,
   initial local-change, fetch and busy failures also leave the board untouched.
   If a later need-user or fail result reports `update.stopped`, run doctor and
   first-start only if doctor passes; otherwise show `update.board_closed`.

Only tests with `CAMPAIGN_BOARD_TEST=1` may set
`CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN` to the exact `file:///...` origin of a local
bare fixture. That gate enables the file transport solely for those tests.
Production accepts only the GitHub HTTPS shape. Release tag immutability is
enforced by the release repository's rulesets, not by buyer-side signature checks.

## WSL root provisioner launch and recovery

Copy the verified script to `/root/campaign-board-provision.sh` with mode 0700
and root ownership. The Windows caller must use this exact launch boundary,
passing each argument separately:

```text
wsl.exe -d Ubuntu-24.04 -u root --exec /usr/bin/env -i /usr/bin/bash -p /root/campaign-board-provision.sh <action> [name]
```

Both `env -i` and `bash -p` are required. Sanitizing inside a script cannot
prevent Bash from reading an inherited startup file before the first line.
The script also re-executes with a minimal environment and starts isolated
Python with explicit environment values. Test overrides are allowed only with
`CAMPAIGN_BOARD_TEST=1` and only for the fixed hook names in the script.

Package output goes to `/var/lib/campaign-board/provision.log` (0600), in a
root-owned 0700 directory. Nothing under `/var/log` is required. Package runs
record the initial `unattended-upgrades` state and restore either active or
inactive on success, failure, or interruption. HUP, INT, and TERM are recorded
while a child runs; apt and dpkg finish before restoration. Service operations
are bounded; a timeout reports `APT_BUSY`. `apt-daily-upgrade.timer` is not
paused, so package lock retries remain necessary.

All actions start in `/` and serialize through the same safe 0600
`/var/lib/campaign-board/lock`. The `owner` action opens only an existing lock
read-only, checks root ownership, regular-file type, one link, exact mode 0600,
a root-owned 0700 parent and no symlinks in the path. It never creates the
lock or its directory and never changes permissions. If the directory or
lock is absent it returns `need-user/USER_NOT_OURS` (10) without writing.
Other actions retain their existing lock creation and permission behavior.
Contention waits up to 60 seconds, then returns `ROOT_BUSY`. A cleaned shell with an unexpected
variable returns `ROOT_FAILED` instead of re-executing again.

The `user` action returns `skip/USER_NOT_OURS` for an existing account without a matching ownership record; the read-only `owner <name>` action uses the same validation and lock and returns `ok/USER_OURS` only for a completed matching UID/token record, otherwise `need-user/USER_NOT_OURS` (10).

Created-user ownership records contain `name:uid:token`, with
`1000 <= uid < 60000` and a random 16-hex token matching the account GECOS
`campaign-board-<token>`. A durable `name:pending:token` precedes useradd.
Creation refuses any existing `/home/<name>` or `/var/mail/<name>` path and
passes `/home/<name>` explicitly as the new home. A read-only parse of
`/etc/login.defs` also checks `MAIL_DIR/<name>` (default `/var/mail`). When
`MAIL_FILE` is set, the home check already covers that spool.
Creation finalizes ownership and locks the password before reporting an
interruption. Retry recovers only accounts matching the token. Legacy
`name:uid` records are not ownership proof and were never released.
Uninstall keeps ownership until all other cleanup records for that name are
gone, so failures after user deletion remain retryable.

Before an owned account replaces a buyer default, the configuration undo record
`/etc/wsl.conf.campaign-board.undo` saves the current value or absence; it stays
unchanged across owned defaults and is refreshed whenever a buyer default is
replaced.
Uninstall restores that state only when removing the current default account,
preserves buyer edits, removes only the default line if no record exists, and
deletes the file only when it was originally absent and is empty after restoration.
The record is removed once no owned default remains, pending accounts cannot be
selected, and the first backup is diagnostic only and is never restored.
A buyer who selects one of our accounts by hand gets the state saved at our last takeover when that account is uninstalled.

Package, account, and certificate update children use separate sessions so
terminal signals reach the Python supervisor, which waits before restoring
service state. Both dpkg and apt
output are captured and appended to the log. Apt lock diagnostics retry every
10 seconds within the same 300-second deadline; timeout returns `APT_BUSY`.

CA import accepts exactly one certificate, including exactly one DER payload
inside the PEM block. It stores and hashes canonical OpenSSL PEM output, and
records success only after the trust-store update completes and the expected
`/etc/ssl/certs/campaign-board-filter.pem` symlink resolves to that certificate.
An identical file without verified success is retried.


## Windows background worker

`board.ps1 start <phase>` and `board.ps1 wait <phase>` support `distro-install`,
`distro-version`, `ca`, `provision`, `clone`, `advance`, `net-probe`, `node`, `python`,
`claude-install`, `deps`, `browser`, `configure`, `doctor`, `login-wait`,
and the test-only `selftest`. No other start/wait phases are accepted. The CIM worker runs with the
caller's token, normally unelevated, in the current user's session. The task fallback uses a limited
token. Both CIM and scheduled-task workers always run System32 Windows PowerShell 5.1.
All workers use the release folder as their fixed working directory.
`distro-install` invokes `wsl.exe --install -d Ubuntu-24.04
--no-launch`; `distro-version` invokes `wsl.exe --set-version Ubuntu-24.04 2`.
Each uses Invoke-NativeWslCommand with a 20-minute timeout and the native child
Job protection. Native output is captured, never emitted. Success records
ok/DISTRO_REPAIRED (0); a timeout or nonzero native exit records
fail/DISTRO_FAILED (20). Native helper unavailability, returned as Code or
thrown, records fail/NATIVE_UNAVAILABLE (20). Rerun `distro` after either repair succeeds.

The worker dot-sources phases.ps1 and network.ps1. Dispatch is ca to
Invoke-PhaseCa, provision to Invoke-PhaseProvision, clone to Invoke-PhaseClone,
advance to Invoke-PhaseUpdate,
net-probe to Invoke-PhaseNetProbe, login-wait to Invoke-PhaseLoginWait, and the
seven remaining body phases to Invoke-PhaseLinuxStep with the phase as step.
No Linux-name argument is supplied: the bodies resolve the saved name.
The body Status, Code and ExitCode become the terminal record. Optional Hosts
is retained as `hosts` and appended after attempt as ` hosts=host,host` in
lastLine. Validated host tokens contain only lowercase DNS labels, dots,
hyphens and comma separators. Legacy records without hosts remain readable.
Both the stored Hebrew message and foreground wait interpolate the same hosts.

Phase deadlines sum every sequential native-call bound, then add 300000 ms
for native cleanup and result publication. The worker reserves 60000 ms of
that margin for terminal publication. `Get-WorkerPhaseTimeout` contains the
table; win-budgets.test.ts recomputes it from the bodies' constants, candidate
count, staged-file count and Windows/both endpoint count. No setup call is
hidden in the margin.

Cold account selection allows root-script install/readback (2 x 300000) and
at most ten candidates, each passwd plus group or owner (2 x 120000): 3000000 ms.
Saved account selection takes no native calls. Provision advances monotonically
through those candidates across conflicts, so the same bound covers the whole
scan. It permits eleven user actions, including an initial saved name outside
the candidate list. Other bodies also allow this cold selection bound, then
owner verification (2 x 300000 + 120000) and home resolution (120000).

| Phase | Sequential bounds in ms | Deadline including 300000 margin |
| --- | --- | --- |
| distro-install, distro-version | 1200000 | 1500000 |
| ca | Windows TLS observation 15000 + root install/readback 600000 + import 300000 | 1215000 |
| provision | selection 3000000 + root install/readback 600000 + packages 1800000 + 11 user actions 3300000 + wslconf 300000 | 9300000 |
| clone | selection 3000000 + owner 720000 + home 120000 + mktemp 120000 + two staged files 720000 (three calls each) + clone 900000 | 5880000 |
| net-probe | selection 3000000 + owner 720000 + home 120000 + mktemp 120000 + two staged files 720000 (three calls each) + probe 330000 (30000 + 20000 per Windows endpoint, 15 hosts) + cleanup 30000 | 5340000 |
| node, python | selection 3000000 + owner 720000 + home 120000 + step 900000 | 5040000 |
| claude-install | selection 3000000 + owner 720000 + home 120000 + step 1200000 | 5340000 |
| deps, browser | selection 3000000 + owner 720000 + home 120000 + step 1800000 | 5940000 |
| configure | selection 3000000 + owner 720000 + home 120000 + answers 120000 + step 1800000 | 6060000 |
| doctor | selection 3000000 + owner 720000 + home 120000 + step 300000 | 4440000 |
| login-wait | aggregate polling budget 600000 | 900000 |
| advance | aggregate update budget 1500000 | 1800000 |

These are worst-case ceilings, not expected running times. Net-probe allows
30000 + 20000 per Windows/both endpoint (currently fifteen). Its fixed 30000 ms
cleanup bound is computed before any worker-budget check, and remains usable
after the budget expires. Native calls otherwise keep their shorter body limits;
Get-PhaseTimeout clamps them to the remaining worker budget. An exhausted
worker budget records fail/STEP_TIMEOUT, preserving an existing ADDTYPE_TEMP
or NATIVE_UNAVAILABLE failure. The task fallback uses the same
phase-specific deadline. Login polling has its own ten-minute aggregate limit
covering all nested calls. Test-only selftest permits 999000 + 300000 ms.
The guarded CAMPAIGN_BOARD_WORKER_BODY_HOOK can replace body functions in fixture
workers; it is ignored unless CAMPAIGN_BOARD_TEST=1.

The start method is CREATE_NEW_CONSOLE with a hidden window pending the
supervisor's confirmation: Windows CI evidence under PowerShell 5.1 and 7
showed that the previously planned detached flag exited 0 without executing
the script, whereas CreateFlags 16 with ShowWindow 0 executed it. Only
Start-WorkerProcess implements process creation, using Win32_Process.Create
and a Win32_ProcessStartup instance typed by Get-CimClass and
New-CimInstance -ClientOnly. No script-host wrapper is used. CI execution does
not prove that Windows Terminal on a buyer's machine never flashes a window.

State is under Get-EntryRoot, normally `%LOCALAPPDATA%\CampaignBoard\phases`.
For each phase:

- `<phase>.entry.lock` serializes short foreground state changes.
- `<phase>.lock` holds JSON containing `attempt`, `pid`, and `created` (UTC
  CIM CreationDate ticks as a string). The worker holds FileShare.None for
  its entire life. The started marker supplies readable identity while the
  exclusive file is open. A busy kernel lock always prevents another launch.
- `<phase>.current` holds 32 lowercase hex digits generated from 16 bytes
  using RandomNumberGenerator.
- `<phase>.started.json` contains the worker's attempt, PID and creation time.
- `<phase>.json` contains `phase`, `attempt`, `status`, `code`, `exitCode`, `startedAt`,
  `endedAt`, `lastLine`, and `message`. This is the Windows worker extension
  of the shared record format. Optional `hosts` carries the body host list.
  `message` comes from the Hebrew catalog with hosts substituted.

All status, marker and current files use UTF-8 without BOM, written through a
temporary file in the same folder, flushed to disk with FileStream.Flush(true)
before File.Replace or File.Move. Writers retry
IOException and UnauthorizedAccessException up to 20 times at 50 ms intervals.
Under the exclusive reservation they can recover from elevated ACL-copy failures
by deleting the target and moving the temporary file. One shared record reader
opens with FileShare.ReadWrite | FileShare.Delete and retries sharing failures
up to five times at 25 ms intervals. Its outcomes are RECORD, ABSENT (confirmed
missing), CORRUPT (readable but empty, unparseable or invalid, including a
malformed current token), and UNAVAILABLE (sharing/access failure or an
unreserved read during the ACL fallback gap). Worker status validation includes
running and terminal fields. With both reservations held and the saved owner
confirmed gone, foreground recovery can normalize CORRUPT like ABSENT. The
worker treats CORRUPT as a stop condition and exits silently with 30 before
ownership, marker or status writes. Wait publishes and returns
fail/STEP_NO_RESULT (20) for corrupt status belonging to the current attempt,
so one wait emits one failure instead of polling forever. A corrupt current
returns STEP_NO_RESULT without an attempt; start can replace it after the same
lock and identity checks. Wait retries UNAVAILABLE within its shared deadline;
start returns running/30 without launching. Lost publication never overwrites
a terminal record that could not be read. The lock
metadata is written through its held handle. A launch reserves that handle
while publishing current and recording the PID and creation time returned by
Create. A queued worker exits immediately when a live started marker matches
the current attempt while the phase lock is busy; otherwise it retries the
launch reservation for ten seconds.
It checks current and existing terminal status and exits silently if superseded,
occupied, or status is corrupt or unavailable.
Its own identity replaces the reservation before its started marker is written.

A repeated start returns running/WORKER_RUNNING (30) without changing current
or launching anything when the lock is held or its saved process is still
alive with matching creation time, or when identity is unknown.
Creation times come first from UTC CIM CreationDate. A CIM failure or timeout
falls back to Diagnostics.Process.GetProcessById(pid).StartTime.ToUniversalTime().
Access denied in that fallback means not ours; GetProcessById ArgumentException
means the PID is gone. Other fallback failures leave identity unknown. Start
returns running/30 on unknown and launches nothing. Wait keeps polling until
its normal timeout. After three consecutive complete waits observing only
UNKNOWN for the same attempt, wait returns need-user/WORKER_STUCK (10). Its
Hebrew catalog line reuses the Mac restart instruction: restart the computer
and paste the installation sentence again. This does not mark the worker lost,
change its status, or authorize replacement. A small `<phase>.unknown.json`
counter is claimed and reset immediately after acquiring the entry lock, before
reading current or status. It is scoped to the attempt; a non-unknown,
unavailable or interrupted wait resets it. Reset is attempted even when the
counter itself could not be read. Per-wait tokens prevent an
overlapping wait from committing another wait's counter. The final commit
rechecks current, terminal status and the saved owner under both locks within
the reserved deadline tail. A confirmed gone process or a reused PID with
different creation time is stale. Exact CIM-versus-StartTime creation-time
comparisons allow one microsecond (10 ticks) for CIM rounding or truncation.
Torn, invalid or oversized
lock-owner metadata is stale once the caller holds the exclusive handle.
Persisted PIDs must be positive integers. An unavailable creation time is
persisted as the explicit string `UNKNOWN`. This marker, or a legacy null or
absent creation time with a valid PID, still requires querying the OS. A gone
PID is stale. A running process created more than two seconds (20,000,000 ticks)
after the owner file's last write time proves PID reuse and is also stale.
This separate margin accounts for the different process-creation and NTFS
last-write clocks; the exact creation-time comparison retains its one-microsecond
tolerance. Read the owner timestamp once, without a separate existence check,
and use it only when its year is greater than 1601. A missing file's 1601-01-01
timestamp or any unavailable timestamp cannot establish reuse.
Otherwise identity remains unknown. Lock owners use the lock file's timestamp;
started markers use their own timestamp. A present malformed creation time
(including an empty string or ticks outside the positive DateTime range) is
stale before any OS query. A live delayed worker whose creation predates its
owner file remains protected from replacement and loss. With both reservations
held, start marks the previous
attempt lost/WORKER_LOST unless it already has a terminal result, then publishes
a new attempt. If current is absent or corrupt, start removes corrupt status
under both locks after confirming owner death, before publishing the new
attempt. A sharing or access failure during deletion returns running/30 and
preserves current. The next worker replaces that phase's valid previous status record.

Start releases its short entry reservation before waiting up to 20 seconds
for the exact attempt's started marker. A marker yields start/WORKER_STARTED
(0). If the marker is late but the process returned by Create is still alive,
start returns running/WORKER_RUNNING (30) and launches nothing else. If that
process is gone, it reacquires both reservations and checks current, the shared
lock identity and the original attempt's status. A terminal result is returned;
an existing nonterminal record is marked lost. Only a gone original attempt
with no matching status permits a replacement through a one-shot scheduled
task, after marking the original lost and publishing a new attempt.

The task is named `CampaignBoard-<phase>-<attempt>`, registered for the current
interactive user with limited privileges, and started immediately. Its wrapper
unregisters itself in finally, including failures while decoding configuration
or setting the working directory. Lost-marking and worker-clean also unregister
tasks in the root task folder whose principal UserId resolves to the current
user's SID, excluding Running and Queued tasks. Unverifiable ownership is
preserved. Wait never performs account-name resolution and keeps tasks whose
principal needs it. Start and worker-clean resolve account names in a background
runspace with a five-second timeout; a timed-out lookup keeps the task and is
cancelled asynchronously so native lookup delays cannot block the caller.
Only the exact task's self-cleanup wrapper additionally accepts a UserId equal,
case-insensitively, to the exact account name used when registering that task.
That name is carried only inside the base64 JSON configuration, never spliced
into PowerShell source, so ASCII and typographic apostrophes stay inert. The
wrapper initializes the name to an empty string before decoding. If decoding
fails, cleanup still checks ownership without the registered-name shortcut.
Eligible task names match exactly
`^CampaignBoard-(selftest|distro-install|distro-version)-[0-9a-f]{32}$`.
The worker checks the shared lock before writing anything, so a delayed task cannot duplicate a live
worker. Another bounded marker wait applies. A live returned process or occupied
lock still yields running/30. If both paths fail, start publishes and returns
need-user/WORKER_BLOCKED (10) and unregisters the task. A delayed task sees
that terminal result and does no work. The wrapper carries state settings as
base64-encoded JSON inside an encoded command because CIM and Task Scheduler
do not inherit the foreground process environment.

Every CIM call has an explicit OperationTimeoutSec; ScheduledTasks calls use
an explicit CimSession with OperationTimeoutSec 20. Identity queries use five
seconds, reduced to one second inside wait. Wait releases the phase lock before
querying identity, then reacquires it and verifies the owner is unchanged.
A timeout after Create uses the local StartTime fallback; if identity remains
unknown, start returns running/30 without scheduling a replacement. Start can take up to roughly
540 seconds in the worst timeout path: three 10-second entry reservations, two
20-second marker waits, bounded identity and launch calls, task operations and
up to three exact-task cleanup passes, plus bounded record retries. Claude must
use a **600000 ms tool timeout** for start, as on Mac. This is an operational
budget for the bounded calls, not a guarantee against a stalled filesystem.

Wait shares one monotonic 110-second deadline across reads, entry locking,
identity checks and publication, reserving two seconds for an in-flight
operation. Lock and polling sleeps are clamped to the remaining time; each
later operation checks the deadline. It reads only the status whose attempt
matches current and rechecks current before returning a terminal result.
Terminal results require matching phase and attempt, an allowed status, a code
matching `^[A-Z][A-Z0-9_]{1,63}$` in the catalog, and one valid progress line
agreeing with those fields. The recorded exitCode must equal the status-derived
exit: ok/skip 0, need-user 10, fail/lost 20 (lost prints fail). Invalid terminal
fields produce fail/STEP_NO_RESULT (20) with its Hebrew catalog message.
Wait rebuilds the progress line from validated fields; it never replays raw
record text. At the deadline it returns running/WORKER_RUNNING (30) without an
attempt because current may have changed during the final sleep. A free lock
whose saved process is confirmed gone without a matching terminal result is
marked lost only after rereading current and status under both reservations.
Current must be ABSENT, CORRUPT, or still name the same attempt; unavailable
reads keep polling. Confirmed loss returns fail/WORKER_LOST
(20). Start again to resume the idempotent phase. A busy kernel lock never
authorizes loss or replacement.

`worker.ps1 <phase> <attempt>` validates both ASCII tokens before state access.
It emits no console lines and never changes stream encodings. The phase body
runs in the worker's foreground; native children use Invoke-Native or Invoke-Wsl
with hidden child creation. Unexpected exceptions after ownership write
fail/WORKER_FAILED (20) without exception text, except ADDTYPE_TEMP and
NATIVE_UNAVAILABLE, which retain their exact fail code (20). Startup CIM and
task fallback catches rethrow either code to board.ps1, whose foreground
catch prints that failure without another launch fallback. Wait uses the same
foreground catch and preserves both terminal failure codes. The worker retains its exclusive
handle through final publication and closes it in finally.

`selftest` is refused unless CAMPAIGN_BOARD_TEST=1, including in beta CI.
It sleeps CAMPAIGN_BOARD_SELFTEST_SECONDS (default 5), then records the exact
WORKER_SELFTEST catalog message. Test-only settings additionally include
CAMPAIGN_BOARD_WORKER_MARKER_MS (at most 20000), CAMPAIGN_BOARD_WAIT_MS (at most
110000), CAMPAIGN_BOARD_WORKER_DELAY_MS, CAMPAIGN_BOARD_WORKER_START_HOOK and
CAMPAIGN_BOARD_WORKER_TASK_HOOK, and CAMPAIGN_BOARD_WORKER_TRANSLATE_HOOK
(the latter substitutes account translation inside the bounded runspace).
Each arbitrary-script hook is guarded by
CAMPAIGN_BOARD_TEST=1; production ignores them. Launch hooks receive
EncodedCommand, and the task hook also receives TaskName, returning a PID/creation identity
when available. Task cleanup invokes the test hook with Operation remove and
TaskName, or Operation clean for a sweep. The fixtures record launch calls and
run the real worker, including a late original racing its replacement and
concurrent record readers during publication.
Windows CI also exercises real CIM under both launcher versions and kills
the launching PowerShell tree mid-phase, then verifies the worker's final JSON.
PowerShell 7 coverage applies only to the launcher; the real CIM worker still
runs System32 Windows PowerShell 5.1.

`board.ps1 worker-clean` is the uninstall hook. Under each phase entry lock,
it removes only the three known phases' inactive `.lock`, `.current`, `.json`
and `.started.json` records, plus the `.unknown.json` wait counter. Live matching
identities and held locks are preserved. When current exists, cleanup acquires
the phase lock with OpenOrCreate before deleting anything, even if that lock
file was missing. It removes that lock afterwards, removes stale entry locks
after releasing them, and continues after a failed deletion. It deletes
current first. If that fails, every other phase file is preserved and cleanup
continues with the next phase, so delayed workers still see their terminal guard.
Elevation
records, unrelated files and other phase names are preserved. It also removes
our verified inactive scheduled tasks even when their state files are already gone.
It returns ok/WORKER_CLEAN (0).

The foreground distro check requests distro-install only when Ubuntu-24.04 is
not registered. A registered distro whose State is not 1 returns the Hebrew
need-user/DISTRO_NOT_READY line instead of repeating installation.

## Installed board skill

The packager moves `client/claude-skill/campaign-board/*` into
`.claude/skills/campaign-board/` in both archives, after verifying source bytes
against Git. The private checkout must never contain that destination. It also
appends the non-comment lines from `client/gitignore.install.txt` to the packaged
root `.gitignore` and leaves that source file out of the archives. The tar drops
the `client/` folder entry when no files remain under it. Both archives omit
explicit `.claude/`, `.claude/skills/` and `.claude/skills/campaign-board/` folder
entries intentionally; extraction creates them from the file paths. Extracted
tar and zip folder trees must match.

The skill guard runs no checkout code. It resolves the account home with the
same system account queries as instruction step 0, ignoring HOME and
CAMPAIGN_BOARD_STATE_DIR. After `/bin/pwd -P`, one system call checks metadata:
`/usr/bin/stat -f '%HT|%Su|%l' "<account home>/.campaign-board" "<account home>/.campaign-board/install-state.json"`.
Without -L, macOS stat does not follow links. Require success and exactly two
lines: `Directory|<account>|...` (positive integer link count) and
`Regular File|<account>|1`, with both owners equal to the resolved account.
Anything else refuses before Read, including foreign ownership, symlinks and
a hard-linked marker. Then use Read on
`<account home>/.campaign-board/install-state.json` as data only. Its `boardRoot`
string must exactly equal the physical current folder, without resolving links,
parent traversal or trailing slashes. Missing, unreadable, malformed or different
state refuses; moved folders and paths retargeted by links do not match.
The marker match is a location guard only, never verification; the saved instruction's own steps are the trust boundary.
If the request names the saved `~/.campaign-board/INSTALL-WITH-CLAUDE.md` or the
original raw.githubusercontent installation sentence, or the conversation
already follows one of those, a refused skill steps aside for that instruction,
never the checkout copy. Other refusals ask buyers to repeat their own request
with the saved instruction named. After a match, every request reads only the saved
`<account home>/.campaign-board/INSTALL-WITH-CLAUDE.md`, never the checkout copy.
The saved instruction's resume steps 0-2 verify the checkout before any board
command or fixes read. A missing saved copy has its own message directing buyers
to copy the original installation sentence from the signup page and add their
request. This Mac skill does not run on Windows or Linux.

Open maps to `first-start`, stop to `stop`, diagnosis to `doctor` (which runs
`doctor --json` internally), support to `support-bundle --reveal`, and removal to
the instruction's explicit-consent `uninstall` flow, and update to the `start/wait update` flow
followed by the deps, python and browser steps, doctor, and first-start when `update.stopped` was reported.
Repairs have at most two attempts per failing id, then support. The agent never
reads the support file or buyer content.

## Windows compiler temporary folders

Every `Add-Type -TypeDefinition` call in install/windows uses
`Invoke-BoardAddType` in lib/native.ps1, including the native Job, network probe
and IShellLinkW helpers. Assembly-only loading in bootstrap does not compile.
PowerShell 7 uses its in-memory compiler unchanged. On Windows PowerShell 5.1,
compilation is unchanged only when TEMP, TMP and `[IO.Path]::GetTempPath()` all
contain only ASCII. Otherwise only the compilation call receives an ASCII TEMP
and TMP, with both original values restored in finally on success or failure.
The effective path matters: .NET Framework's GetTempPath expands ASCII 8.3
aliases back to long names, which can reintroduce Unicode. The product does not
use FSO or short paths; `AddTypeTrivialShortTemp` remains an A2 evidence-only
comparison. After switching TEMP/TMP, require GetTempPath to equal the private
folder using full paths, trailing directory separators removed, and an
ordinal-ignore-case comparison. A mismatch returns `ADDTYPE_TEMP` before compilation.

Use one persistent private ASCII folder per Windows user:
`%ProgramData%\CampaignBoard-tmp-<random 32 hex>`. Its name is recorded in
`Get-EntryRoot` as `addtype-temp.json` with `{version: 1, path}`. Use the existing
private-file rules (Set-NetworkPrivateFile / Write-NetworkPrivateBytes): protect
the record before reading, write bytes only after the temporary file is private,
and publish by atomic move/replace. Refuse a foreign-owned or reparse record.
A separate `addtype-temp.lock` serializes foreground/elevated acquisition for up
to ten seconds, including initial creation. Native-only callers lazily load the
entry and network libraries for these shared state/private-file functions.

On each call, reuse the recorded folder only after full verification: its full
path is ASCII, a direct child of the Windows CommonApplicationData known folder,
and named `CampaignBoard-tmp-` plus 32 lowercase hex digits; neither it nor any
ancestor is a reparse point; its owner is the current SID; and it has a protected
DACL with exactly one inheritable FullControl Allow rule for that SID, with no
propagation flags. Never read or write a SACL. A missing or malformed record,
missing folder or failed folder verification causes creation and recording of a
new random folder. Never repair, take ownership of, or delete the old folder.
Reused folders need not be empty; their contents are never enumerated or removed.

The direct ProgramData child avoids a shared intermediate directory owned by
another account and needs no administrator-created parent. ProgramData must be
ASCII with no reparse ancestors. Refuse an already existing random candidate.
Build DirectorySecurity with the current SID as owner, a protected DACL and the
single FullControl CI|OI Allow rule before creating anything. On PowerShell 5.1,
use `[IO.Directory]::CreateDirectory($path, $security)` so the folder is private
in the creation call, with no inherited Users-access window. PowerShell 7 direct
Windows ACL tests use FileSystemAclExtensions.Create; its compiler bypasses this
route. Verify the new folder's security and emptiness, then verify its path and
security again immediately before compilation. A creation, record-write or final
verification failure prevents compilation and leaves the folder untouched.

Never delete the private parent or its contents after compilation, and perform
no cleanup retries. Elevated CodeDom TempFileCollection finalization can revisit
its high-integrity subdirectory later; removing the parent would let another
account recreate that path before the elevated finalizer acts. CodeDom deletes
its own temporary files. Leftover files stay private, and future compilations
reuse the parent. Abandoned folders (failed verification, failed record writes)
remain untouched; they can accumulate silently and are not publicly logged.

Failure to acquire or verify the safe compiler folder returns
`fail/ADDTYPE_TEMP` (exit 20) with the Hebrew support message. This can be returned
by `enable-wsl`, `wait-enable-wsl` (from the elevated worker), `distro`, `network`,
`ca`, `net-probe`, `linux-name`, `root-script`, `provision`, `clone`, the Linux
steps (`node`, `python`, `claude-install`, `deps`, `browser`, `configure`, `doctor`,
`claude-status`), `answers-ready`, `claude-login`, `login-wait`, `shortcut` and `first-start`.
Initialize-NativeAnswers uses Invoke-BoardAddType, like the other three source
compilers. Answers-ready maps compiler-folder failures through
Get-PhaseReleaseFailure. Configure retains the Windows answers file if the
conditional delete cannot run; ordinary deletion failures still allow configure
to continue, but ADDTYPE_TEMP stops it with fail/ADDTYPE_TEMP. The already
received Linux answers remain available for a later retry.
The elevated worker stores `code=ADDTYPE_TEMP` for a compiler-folder failure or
`code=NATIVE_UNAVAILABLE` for a native-helper failure, with `exitCode=20` in
either failed result, including the protocol line. The foreground maps either
code to the Hebrew support message before
considering a pending restart. Older results without `code` still use the
existing state-based mapping.

## Windows filtered internet

Run the foreground `board.ps1 network` command before any WSL work. It reads
`both` and `windows` hosts from the manifest-verified `install/endpoints.txt`
and observes their whole TLS chains from Windows with SNI. Every chain element's
DER is retained, along with the server-sent certificates from the TLS callback's
`chain.ChainPolicy.ExtraStore` on .NET Framework 4.x and .NET. If ExtraStore is
empty, the built chain elements are used as the sent-certificate fallback.
Connections run in parallel within one 15-second budget;
no HTTP request or user data is sent.
The foreground phase stays below two minutes. Each element's SHA-256 fingerprint
and subject key identifier are compared with the shipped, manifest-verified
`install/mozilla-roots.txt`. A host is Mozilla-clean if any element's full
fingerprint is listed, or a non-root element's key identifier is listed (a
cross-signed Mozilla key). The last element is the root and counts as Mozilla
only by its full fingerprint, never by its subject key identifier alone.
A host is also Mozilla-clean when a sent or built certificate has an Authority
Key Identifier (OID 2.5.29.35) keyIdentifier matching a listed Mozilla key id,
provided its subject differs from its issuer (both as encoded bytes and as decoded
names), its encoded subject
equals the last built-chain element's encoded subject, and its public key equals
that element's public key (algorithm OID, encoded key value and encoded parameters
must all match exactly). The AKI keyIdentifier must also differ from the
certificate's own subject key identifier. These checks restrict the AKI rule to
the shape of a cross-sign of the built root and reject self-issued (equal issuer and subject names, as encoded bytes or decoded names) certificates.
Absent algorithm parameters (null on .NET 7 and later, empty on .NET Framework)
compare as equal to each other and never equal to encoded parameters.
The C# helper parses this `[0] IMPLICIT OCTET STRING` directly from raw DER
without additional assemblies. An AKI containing only issuer and serial number
is ignored. This covers a server-sent cross certificate issued by a Mozilla key
even when Windows builds a chain ending at its self-signed Windows-only form.
A known limitation is that an intermediate cross-signed directly by a Mozilla
root, while Windows builds through a Windows-only root, is classed inspected:
the Windows-only root is exported if it meets the export checks below.
A forged or copied AKI match is harmless to certificate export: it can only
suppress export, never cause an additional certificate to be trusted in Linux.
If Linux cannot validate that connection, trust fails visibly in `net-probe`.

Only when neither the built-chain checks nor the sent/built AKI checks match
Mozilla is the last built-chain element considered for
export. Its exact fingerprint must be in CurrentUser Root or LocalMachine Root,
TLS certificate validation must succeed, and an X509BasicConstraintsExtension
must have CertificateAuthority true. Only then is the root certificate exported.
An untrusted, invalid or non-CA inspection root returns `fail/NET_UNTRUSTED`
before any record or PEM is saved. Different inspection roots return
`fail/NET_MULTIPLE_ROOTS`. Unreachable endpoints return
`need-user/NET_BLOCKED hosts=<comma-separated ASCII hosts>` (exit 10).
The Hebrew catalog substitutes the same host list into `{hosts}`.
Successful observations return `ok/NET_CLEAN` or `ok/NET_INSPECTED` (exit 0).
Failures return exit 20. The public command prints one Hebrew line and one
`@@board step=network status=... code=...` line, with `hosts` on blocked results.

`%LOCALAPPDATA%\CampaignBoard\network.json` is atomically replaced and contains
`version: 1`, UTC `observedAt`, `inspectionRootFingerprint` (SHA-256 or null),
and `hosts` summaries with reachability, root fingerprint, key id, Mozilla
membership and Windows trusted-root membership. `filter.pem` contains exactly
one PEM certificate, with LF endings and 64-character base64 lines. Both files
use a temporary file whose inherited ACLs are disabled and access is granted
only to the current Windows user before any data is written. Existing destination
files receive the same protected ACL before atomic replacement. Private-file
protection refuses reparse points and directories before reading security.
It reads only the Owner section, then builds a fresh FileSecurity with a
protected DACL containing only the current user's FullControl allow rule.
An existing destination must already be owned by the current SID; another
owner is refused without changing the ACL or bytes. Only the empty temporary
file just opened with CreateNew is passed with `-NewFile`; its owner is set
only if different (an elevated token can default to Administrators).
The DACL is persisted through .NET FileInfo.SetAccessControl on PowerShell 5.1
or FileSystemAclExtensions.SetAccessControl on PowerShell 7. An unchanged owner
is never marked modified and no SACL is read or written, so protecting an
existing standard-user-owned file does not request unnecessary owner/audit
privileges. All ACL failures remain closed. A clean record removes the previous
PEM. Failed observations do not replace a record.

After `distro`, before package installation or any Linux download, call
`Invoke-PhaseCa`. It re-observes every Windows endpoint, including when the saved
record is clean. It computes the network decision before checking for changed
roots. Untrusted, invalid and non-CA inspection observations return
`fail/NET_UNTRUSTED` first; multiple roots or blocked endpoints also keep their
network failure codes. If both observations are clean it returns `skip/NET_CLEAN`
without WSL calls. An inspection root appearing after a clean record returns
`fail/NET_ROOT_CHANGED`; the buyer reruns the installation sentence, which reruns
`network`. For an inspected record, it requires the same inspection fingerprint
and checks the saved PEM against the observed certificate. A changed root,
disappearing inspection root or changed PEM returns `fail/NET_ROOT_CHANGED`
before any root call. Unreachable or untrusted observations keep their network
failure codes. The manifest-verified root script is installed and read back
using the existing root-script checks. CA import uses exactly:

```text
wsl.exe -d Ubuntu-24.04 -u root --exec /usr/bin/env -i /usr/bin/bash -p /root/campaign-board-provision.sh ca
```

PEM bytes are passed unchanged on stdin, never in arguments or shell text.
The existing root action contract remains unchanged: one PEM certificate,
maximum 65536 bytes, with success only after the Linux trust store is updated.
The result is `ok/CA_IMPORTED` or `skip/CA_PRESENT`. Root-call `ROOT_BUSY` and
`PROVISION_TIMEOUT` map to `fail/ROOT_WAIT`, as in `Confirm-PhaseOwner`.

Once the owned Linux account is available, net-probe runs before clone or other user downloads. However, provision's apt downloads necessarily precede net-probe because it needs /usr/bin/curl, so a filter blocking only inside Linux surfaces first as a provision package failure.
Call `Invoke-PhaseNetProbe` for both clean and inspected connections; it needs
only that account and the verified Windows release files, not a checkout.
Claude sequences distro, network, consented ca, provision, net-probe, source,
then clone. Each worker runs one body.
`ca` and `net-probe` are exposed by start/wait and the gated phase-test.ps1
test driver. They are not public foreground board commands.

The probe verifies the release's `install/wsl/net-probe.sh` and endpoints,
checks ownership of the saved Linux account and resolves its home via getent.
Get-NetworkHosts accepts only lowercase names with the same grammar as the
worker record reader: `[a-z0-9]+(?:[.-][a-z0-9]+)*`. Uppercase or malformed
endpoints fail before producing an unreadable result record.
As that user, it makes a private mktemp directory under the resolved home,
stages each file through the shared `Copy-WslUserBytes` helper: create the
empty target with `/usr/bin/install -m 0600 /dev/null <stage>/<file>`, fill it
from inherited fd 0 with `/usr/bin/dd of=<stage>/<file> conv=notrunc,nocreat
status=none` and the verified bytes on stdin, then verify
`/usr/bin/sha256sum <stage>/<file>`. The output must equal the lowercase SHA-256
of those bytes, two spaces and the target path, with only an optional trailing
LF or CRLF. Run 46452916800 showed that WSL's stdin relay pipe is root-owned mode
0600, so an ordinary user cannot reopen /dev/stdin but can read fd 0.
Any native Code, nonzero exit, timeout, truncated read-back, hash mismatch or
error thrown inside the helper returns `CLONE_STAGE_FAILED`; each call retains its two-minute bound through
`Get-PhaseTimeout`. It then runs `/usr/bin/bash --norc <stage>/net-probe.sh`.
The directory is removed after completion or failure. The script refuses root, independently resolves
home using getent and never reads the inherited HOME. It exports SSL_CERT_FILE,
CURL_CA_BUNDLE, REQUESTS_CA_BUNDLE and NODE_EXTRA_CA_CERTS, all pointing to
`/etc/ssl/certs/ca-certificates.crt`. Each Windows/both host is tested with:

```text
/usr/bin/curl -q -sS --proto =https --max-time 20 -o /dev/null https://<host>/
```

Any HTTP status counts as reachable; TLS and connection failures are blocked.
The script prints exactly one line, either
`@@board step=net-probe status=ok code=NET_OK hosts=` (exit 0), or
`@@board step=net-probe status=need-user code=NET_BLOCKED hosts=a,b` (exit 10).
The Windows body validates the status, exit code and host names before
returning the result. Setup failures return a single fail line and exit 20.

Synthetic observations use `CAMPAIGN_BOARD_NETWORK_OBSERVATION` only when
`CAMPAIGN_BOARD_TEST=1`. The JSON fixture supplies each host's DER root,
reachability and Windows trust membership; fingerprint, key id and Mozilla
membership are still derived by the library. Bash curl/getent/id hook paths
also require that test gate; hooks outside test mode are refused. Production
uses fixed absolute commands. Test hooks never bypass an actual root UID.


## Windows Claude login

The three bodies are reachable through the test-only `phase-test.ps1` driver.
The worker package remains gated. `Invoke-PhaseLinuxStep claude-status` has a
120-second native timeout and maps the Linux terminal line to a phase result.
The probe refuses root, loads the saved account environment, and requires the
absolute saved `CAMPAIGN_COUNCIL_CLAUDE_BIN` to pass the same offline
`linux-claude.py check` used by configure and doctor. A missing or invalid
path returns `need-user/CLAUDE_CLI_MISSING` (10).

The probe runs `auth status --json` with stdin closed and a hard 20-second
bound. Isolated `/usr/bin/python3 -I` captures stdout only in memory and
suppresses stderr. It selects only boolean `loggedIn` and string
`subscriptionType`/`planTier`. Tier normalization matches the Mac probe:
trim and lowercase; use planTier only when subscriptionType is empty, mapping
a planTier beginning with `max` to `max`. All other fields are discarded.
Identity is never printed, logged, or persisted. Unparseable JSON, a failed
command, timeout, or a false/non-boolean login flag returns
`need-user/CLAUDE_LOGIN` (10). The shipped call fixes the probe bound at 20
seconds. Every exit kills the original process group, even if its leader has
exited. On timeout it closes stdout without reading again and bounds the wait
for the leader to one additional second; escaped descendants cannot keep the
probe waiting for EOF.
The tier required by `rules.json` returns `ok/CLAUDE_READY`; an absent tier
returns `ok/CLAUDE_TIER_UNKNOWN`; another tier returns `fail/CLAUDE_TIER` (20).
Probe success never records installation completion or changes another step.

`Invoke-PhaseClaudeLogin` resolves the saved name, confirms ownership, resolves
and validates the home, and runs the status body once. Only
`need-user/CLAUDE_LOGIN` opens a window; every other result returns immediately.
`Start-WslWindow` in `native.ps1` validates the launch arguments and starts
one visible console without waiting, using `wsl.exe` from
`[Environment]::SystemDirectory` and `ConvertTo-WindowsArgument`. Safe tokens
are passed unquoted because wsl.exe keeps quotes on option tokens:

```text
wsl.exe -d Ubuntu-24.04 -u <name> --cd <home> --exec /usr/bin/bash --norc -p <home>/campaign-board/install/wsl/login-window.sh
```

`--exec` skips the account's login shell. Bash `-p` ignores inherited
`BASH_ENV`, `ENV`, `SHELLOPTS` and exported functions; the script also keeps
`unset BASH_ENV ENV`.
The child inherits `WSL_UTF8=1` and an empty `WSLENV`; the parent's previous
values are restored immediately after process creation. Start success returns
`need-user/CLAUDE_LOGIN_WINDOW` (10), and failure returns
`fail/LOGIN_WINDOW_FAILED` (20). The Linux window script refuses root, loads
the account environment and CA variables, structurally checks the saved CLI,
and runs its `auth login` in the foreground with the terminal attached.
Catalog messages explain browser sign-in and returning to the conversation.
After login exits, and on every early failure after the root check, the
window waits for Enter for up to 600 seconds. Root refusal stays immediate.

No BROWSER helper is built or configured. First perform the manual 30-minute
check on real Windows 11 using the real launch path: invoke the `claude-login`
phase, or run the exact `wsl.exe --exec` command above with `WSL_UTF8=1` and
an empty `WSLENV`. Verify the CLI's own browser opener with no BROWSER helper.
A bare interactive `claude auth login` is not a valid check: the window runs
with `--norc -p`, an empty `WSLENV`, and PATH reset to
`/usr/bin:/bin:/usr/sbin:/sbin` before loading the saved environment, without
`/mnt/c` Windows folders. In that same console, verify that both Hebrew lines
are readable. If the console reverses Hebrew, make the window lines minimal
and carry the explanation in the chat message `CLAUDE_LOGIN_WINDOW`.
Only a failed real-machine browser check permits a helper. The single marked
comment in `login-window.sh` is the future insertion point. This check cannot
be replaced by host fixtures.

`Invoke-PhaseLoginWait` is a foreground phase body for later sequencing by the
Windows background worker. It polls the status
body every 10 seconds for at most 10 minutes, continuing only on
`need-user/CLAUDE_LOGIN` and `need-user/STEP_BUSY`. Every other result returns
immediately. The remaining deadline bounds nested owner, home and status
native calls as well as sleeps. Native timeout cleanup may take additional
time. A successful result (ExitCode 0) is returned even when it arrives after
the deadline. For every other late result, expiry returns
`need-user/CLAUDE_LOGIN_TIMEOUT` (10). At least one status probe always runs
before a timeout is reported, even when a slow start used up the deadline.

Only with `CAMPAIGN_BOARD_TEST=1`, strict positive decimal overrides
`CAMPAIGN_BOARD_LOGIN_INTERVAL_MS` and `CAMPAIGN_BOARD_LOGIN_DEADLINE_MS`
can shorten their respective defaults. The existing WSL executable/prefix
hooks apply to the window launch. A test-only
`CAMPAIGN_BOARD_LOGIN_START_RECORD` records the exact file, argument list and
environment instead of opening a console. The test-only absolute
`CAMPAIGN_BOARD_CLAUDE_CHECK` replaces only the offline structural check so
macOS fixtures can run a shell stand-in for the Linux ELF; production ignores
it. The real structural checker and its production rules are unchanged.

## Windows desktop shortcut and first start

`install/windows/board.ps1 shortcut [name]` and `first-start [name]` are
foreground Windows commands. The same bodies are available through
`phase-test.ps1` in test mode. They resolve the saved Linux account, confirm
ownership, and resolve its home before constructing a command. They do not
change Linux `board.sh run` semantics.

`shortcut` uses `[Environment]::GetFolderPath('Desktop')`, including redirected
OneDrive and localized folders. The Unicode name comes from
`install.win.SHORTCUT_NAME`. The Unicode `IShellLinkW` / `IPersistFile` API creates
`<name>.lnk` under a temporary name, then a non-overwriting rename publishes it.
This preserves Hebrew shortcut names and profile paths on English-locale Windows;
WScript.Shell converts paths through the ANSI code page and can fail on them.
The C# helper compiles once per process and releases its COM objects after
`IPersistFile.Save` or `Load`. Commands must fit the installer's 1024-character
`INFOTIPSIZE` argument buffer, including the terminating NUL; longer commands
return `fail ENTRY_STATE` before publication instead of being truncated. Its target is
`[Environment]::SystemDirectory\wsl.exe`; `ConvertTo-WindowsArgument` passes
safe tokens unquoted because wsl.exe keeps quotes on option tokens:

```
-d Ubuntu-24.04 -u <name> --cd <home> --exec /usr/bin/bash --norc -p <home>/campaign-board/install/wsl/launch.sh
```

The working directory is the Windows user profile. Only the release's fixed
`app/favicon.ico` is eligible for copying to
`%LOCALAPPDATA%\CampaignBoard\board.ico`, using a temporary file and a
non-overwriting move. An existing icon is reused only when its path and SHA-256
match the ownership record. If the shipped icon changes, a temporary copy
replaces the owned icon after an ownership recheck, retaining a backup with the
old recorded `IconSha256`. A backup is restored or deleted only when its hash
still matches and it is not a reparse point; mismatching backups stay untouched.
If refresh replacement fails after moving the old icon to backup, restoration
uses a non-overwriting move when the icon path is missing. After a failed refresh,
the old icon is kept if it still passes the ownership check; otherwise the
shortcut uses wsl.exe's icon. Foreign or buyer-edited
icons stay untouched and the shortcut uses wsl.exe's icon.
`%LOCALAPPDATA%\CampaignBoard\shortcut.json` records `Path`,
`TargetPath`, `Arguments`, `WorkingDirectory`, `Sha256`, `IconLocation`,
`IconPath`, and `IconSha256`. An existing shortcut belongs to us only when its
recorded path and hash match and it is not a reparse point. If the desired
command or icon changed, a temporary shortcut replaces that owned file after
an ownership recheck. This refreshes shortcuts from earlier builds whose
recorded Arguments quoted every token, and records the new arguments and hash.
Foreign or buyer-edited files return
`need-user SHORTCUT_EXISTS` untouched. Shortcut and icon hashes are computed
from their temporary files before publication. A failure to write the ownership
record returns `fail ENTRY_STATE`. It removes a newly published shortcut or
new icon only if that file still matches its pre-publication hash. A refreshed
icon is instead restored from its verified backup, provided the refreshed icon
still matches its pre-publication hash. Each cleanup action is best effort and
cannot change the phase result. A refused Desktop write
falls back to the profile root and returns `ok SHORTCUT_HOME`, with `Folder`
substituted into the catalog line. Normal creation returns `ok SHORTCUT_CREATED`;
an unchanged owned shortcut returns `skip SHORTCUT_PRESENT`. Both
`SHORTCUT_PRESENT` and `SHORTCUT_EXISTS` include `Folder` for the catalog line,
which names the shortcut and the folder.

In test mode only (`CAMPAIGN_BOARD_TEST=1`), an absolute
`CAMPAIGN_BOARD_ERROR_RECORD` path receives the caught exception's `ToString()`
and `ScriptStackTrace` before a shortcut `ENTRY_STATE` result. Diagnostic writes
are best effort and use UTF-8 without a BOM, as do the test launch records.

Windows uninstall/cleanup FOLLOWUP (uninstall package remains gated): account
for the persistent `addtype-temp.json` record, `addtype-temp.lock`, and its private
`%ProgramData%\CampaignBoard-tmp-<random 32 hex>` folder, including abandoned
folders. Design removal only after all compiler processes and deferred CodeDom
finalizers are finished, with ownership, ACL and reparse verification. Do not
remove or repair these folders during compilation. No uninstall implementation
is included in this change.

The future uninstall package must remove a shortcut only when `shortcut.json`
matches its path, target, arguments, working directory, and current hash. Never
remove a same-named foreign file or a shortcut changed by the buyer.

`first-start` invokes the read-only `launch.sh --check-ready` probe through
`Invoke-Wsl`. It requires a completed doctor entry in Linux `install-state.json`
for the current board root and release. Missing or invalid readiness returns
`need-user FIRST_START_NOT_READY`. `Start-WslWindow` builds the shortcut command
in `-Describe` mode and launches that same command for first start, with the
same profile working directory. It creates a visible independent console,
without waiting or redirecting streams, so the running board is outside the
installer tool call. Results are `ok FIRST_START_OPENED` or
`fail FIRST_START_FAILED`.

The Linux launcher refuses root before account-controlled reads, unsets
`BASH_ENV` and `ENV`, takes the shared maintenance lock without creating state,
requires an existing saved env file, loads CA settings through
`cb_tools_linux_env`, and checks
the saved CLI structurally through `cb_tools_linux_claude`. PATH contains only
the pinned Linux Node directory, the saved CLI folder, `/usr/bin`, and `/bin`.
A missing or non-executable pinned Node reports `launcher.failed`. Before the
environment loader restricts PATH, the pinned Node invokes the application's
`resolveWindowsPowerShell` and retains its result in
`CAMPAIGN_BOARD_POWERSHELL_PATH`. The server and `open-browser.mjs` inherit this
single supported override. If the early lookup fails, times out, or finds no
executable, the override is unset and startup continues with the application's
default lookup. For the override and PATH entries the resolver
accepts only an absolute real path to an executable regular file ending in
`Windows/System32/WindowsPowerShell/v1.0/powershell.exe` (the rule PATH entries
already had; no mount-type check, so newer WSL drive mounts keep working). It
tries the validated override, the default `/mnt/c` location (unchanged, trusted
when executable), then inherited PATH;
this supports alternate mount roots and Windows drives without widening the
server PATH. Node injection variables are cleared for the early resolution.
It shares `server.sh` / `ops.pl` maintenance and server locks, `starting.lock`,
and `server.json` with the existing operations. Doctor runs with the selected
PORT and a 90 second bound; the shared helper selects 4310 through 4319 and
reads PREVIEW_PORT from `.env.local`. A live server is reused; a startup in
progress is reported without starting a second server.

The server runs `node_modules/.bin/next dev -H 127.0.0.1 --port $PORT`. A bounded
120 second HTTP 200 wait uses `/usr/bin/curl`. `open-browser.mjs` imports the
application's `windowsBrowserLaunch` through `importTypeScriptModule` and spawns
its command. Before importing the helper, it accepts only the complete URL
`http://127.0.0.1:4310` through `http://127.0.0.1:4319`, optionally followed by
one slash. Failed browser opening prints a catalog line containing the URL.
If a server is already open and browser opening fails, the URL remains visible
through the exit-10 wait. Every already-starting result also uses exit 10.
No keep-awake process is started. The window explains that closing it stops the
board and that the computer must stay on and plugged in. Cleanup checks both
PID and process start identity before killing its own server and removes only
its matching record. Cleanup runs and descriptors 3, 4, 5 and 6 close before
any wait for Enter, so a waiting failure holds no startup or maintenance lock.
Failures wait for Enter for up to 600 seconds. A normal
server exit or a console-close signal does not wait for Enter.

Test-only hooks require `CAMPAIGN_BOARD_TEST=1`: `CAMPAIGN_BOARD_SHORTCUT_RECORD`
records shortcut fields instead of using COM; `CAMPAIGN_BOARD_SHORTCUT_DESKTOP`
and `CAMPAIGN_BOARD_SHORTCUT_PROFILE` select fixture folders. The existing
`CAMPAIGN_BOARD_LOGIN_START_RECORD` records the visible command without launch.
Linux fixtures must also pass `--test` as the first launcher argument. Neither
the shortcut nor first-start passes that argument. Without it, the launcher
unsets inherited `CAMPAIGN_BOARD_TEST` and every `CAMPAIGN_BOARD_*` test hook
before reading state; the validated `CAMPAIGN_BOARD_POWERSHELL_PATH` production
override is retained. Linux fixtures use the existing tool/environment hooks and
`CAMPAIGN_BOARD_BROWSER` to record URL opening, with
`CAMPAIGN_BOARD_HTTP_SECONDS` to shorten the HTTP bound.

## Windows instructions for Claude

INSTALL-WITH-CLAUDE-WINDOWS.md is the Windows buyer entry; the Mac guide stays
Mac-only. It ships in both client archives and therefore the beta snapshot,
which is copied from the packaged client. Its embedded ASCII bootstrap is
byte-for-byte install/windows/bootstrap.ps1 except the three release header
values. The release ceremony fills RELEASE_ZIP_URL with the immutable GitHub
release ZIP URL, RELEASE_ZIP_SHA256 with that ZIP's digest and RELEASE_COMMIT
with archive commit X in lowercase 40-hex. Each placeholder occurs once in the guide.
Bootstrap rejects both __ and RELEASE_ placeholders as BOOT_UNCONFIGURED and
requires lowercase BoardCommit, matching source validation.
scripts/release-windows.mjs fills these three pins, always writing lowercase
commits (see "Windows release tool").
Never replace a pin after a download mismatch. The guide derives source owner/repo
from the pinned ZIP URL and uses the header commit X for source; it never
substitutes a branch, latest commit or private repository. The release guide
may be published at a later commit, but the requested checkout is X.

Claude resolves the absolute state root using the listed read-only command,
then writes the fixed block to <state-root>/bootstrap.ps1 using Write and runs
the exact Bash single-quoted or PowerShell script-block forms in Windows entry. Board invocations read current.json on every call.
Only listed commands are allowed; buyer text is data and only enters answers
via Write. Secrets, account fields, raw logs and child authentication output
are never shown. Explain in plain Hebrew; machine lines are for Claude.
Ask consent before changes, especially bootstrap/download, WSL/UAC, filter CA,
software installation, answers/configuration, shortcut and first start.

Order: 0 bootstrap; 1 status then enable-wsl/wait-enable-wsl as needed;
2 distro and named repair start/wait; 3 network and consent before ca;
4 provision, net-probe, source, clone; 5 node, python, claude-install;
6 claude-status, claude-login when needed, login-wait; 7 deps, browser;
8 answers-ready, keep/replace consent for saved answers or the two business
questions, Write new answers.json after consent, configure; 9 doctor;
10 consent, shortcut and first-start. On restart, paste
the same installation sentence and resume from status after bootstrap.
Status routing: STATUS_RUNNING calls wait-enable-wsl; STATUS_ENABLED goes to
distro; STATUS_EMPTY returns to bootstrap; STATUS_READY, STATUS_CANCELLED and
STATUS_FAILED ask consent then enable-wsl. WSL_PRESENT skips directly to distro.
Wait only for an active elevation request or an enable-wsl tool timeout.
Distro WSL_MISSING returns to consent and enable-wsl. A second WSL_MISSING right after WSL_ENABLED asks the buyer to restart; if it repeats after the restart, support without another UAC prompt. Ask consent before a named
distro repair. Repeat every wait on running/30; a start returning start/WORKER_STARTED (exit 0) or
running/WORKER_RUNNING (30) means call wait. Never advance without terminal ok/skip. CLONE_FOLDER_EXISTS
goes to support. After subscription changes retry board.ps1 claude-status.
CLAUDE_TIER_UNKNOWN requires subscription confirmation; CLAUDE_TIER requires
buyer action. NET_BLOCKED names the hosts to ask the filter provider to allow.
The first-start window owns the board: closing it stops the board. Explain
shortcut folder fallback and OneDrive desktop sync without changing settings.
On need-user follow the returned Hebrew line; on failure stop for support.
Windows has no support bundle yet: send the last Hebrew and machine lines.
worker-clean is a consented support-only cleanup command. Uninstall is not
available yet on Windows; ask support. Windows release updates use update-check and the consented advance worker described below.

## Windows release tool

X is a commit in the public client repository containing the approved packaged
client snapshot. It is not a private source commit. The release ZIP is built
from X's own Git objects, honoring committed export-ignore attributes, checking
archive names, mode bits and every exported byte against Git blobs, and running
the existing privacy scanner on every packaged file. Release Git commands discard
inherited GIT_* variables, disable system/global configuration and attributes,
filesystem hooks, reference-transaction hooks, fsmonitor, the untracked cache,
replacement objects, grafts, lazy fetching, commit signing and signature display.
Repository configuration (including include/includeIf files) defining any hook,
extensions.partialClone or a true remote.*.promisor is refused before object reads;
non-empty Git info/grafts is also refused. Hook inspection excludes only the tool's
own command-line hook-disable override and repeats before each Git write.
ZIP building also refuses non-empty Git info/attributes and evaluates committed
export-ignore paths from the repository root. Parents are read from raw commit
headers. Release preparation uses no working-tree
Git operations, archive filters or index writes. Its stored entries and fixed
timestamps make the same X produce identical ZIP bytes across macOS, Ubuntu
and Windows. The first
line of MANIFEST.sha256 is `# commit X` with X expanded to its full lowercase SHA.

From the client checkout whose HEAD is X, run
`node scripts/release-windows.mjs prepare --repo <owner>/<repo> --tag win-vN.N.N`.
The repository argument names the public release repository used for both the
ZIP URL and the installer's clone. The Windows guide must be present with each
RELEASE_ placeholder exactly once. The tool writes
`dist/release/<tag>/board.zip` and `board.zip.sha256`, fills only the three guide
pins, validates the embedded bootstrap, and creates Y with parent X. Y changes
only INSTALL-WITH-CLAUDE-WINDOWS.md, preserving its 100644 mode. The tool creates
ref `release/<tag>` at Y and refuses an existing ref. HEAD, the index and source
files stay untouched, including any local changes. Existing different output
files are refused. It prints X, Y, TAG, URL, ZIP, ZIP_SHA256 and REF as machine
lines, with REF equal to `release/<tag>`. It never tags,
pushes or accesses the network. On branches without the Windows guide, prepare
and check fail clearly instead of synthesizing buyer instructions.

`node scripts/release-windows.mjs check [Y] [--zip <file>]` defaults to HEAD.
It verifies the single parent X, exactly one raw tree diff record for the guide
with unchanged 100644 mode, exact substitutions and both X and Y bootstraps,
then rebuilds from X without checking it out and compares the SHA-256. The
optional ZIP must match too. Temporary files are always removed. Successful
output includes RELEASE_CHECK=ok, X, Y, TAG and ZIP_SHA256. Usage errors exit 2;
validation failures exit 1 with a named reason on stderr.

The windows-release-check workflow runs only on manual dispatch (private
repository rule), with read-only contents permission. It is dispatched on the
public beta branch release/<tag> whose head is Y. Its Ubuntu job checks
GITHUB_SHA and records X, Y and ZIP_SHA256 in the summary. The dispatch ref
must equal `release/` plus the printed TAG, else the job fails. These values
are read from the environment. No push triggers it.
The workflow file must exist on the beta repository's default branch with
Actions enabled (GitHub offers manual dispatch only then). Dispatch only on
release/<tag>:
any failed or cancelled windows-release-check run on Y blocks the verifier
for that Y for good, so a new Y and a new win-vN.N.N tag are needed
(lane tags are immutable). The MacBook verifier needs direct HTTPS access to
api.github.com (it clears proxy variables).
In ceremony step 2, make X and Y available on the public beta release branch
so that this job can confirm Y without sign-in. The beta repository can differ
from the release repository in the guide URL; the download verifier takes its
name explicitly.

Ceremony order (plan v6 section 7.1), after both reviewers approve the recorded
commit, the credential-rights proof passes and the deploy keys are checked:

1. Push Y and the immutable Windows lane tag using Touch ID on the owner's
   MacBook. The release tool itself does not perform this step.
2. Push X and Y to the public beta branch release/<tag>.
3. On the public beta repository, start windows-release-check by manual dispatch
   on branch release/<tag> (its head is Y) and wait until it succeeds.
4. The owner signs in to the release-owner account in Safari, creates a draft
   release, and uploads board.zip.
5. The owner downloads that same ZIP from the draft page in Safari into
   ~/Downloads. Safari's Open safe files after downloading must be off.
6. Run `scripts/release-verify-download.sh <client checkout> <Y> <X> <ci owner/repo>`
   on the MacBook. Y and X must be full lowercase 40-character commit hashes.
   X is the approved snapshot commit recorded by the coordinator. The verifier
   requires Y's embedded X and sole parent to equal that argument, and exactly
   one raw tree diff record changing the guide with unchanged 100644 mode.
   It requires a regular, non-symlink ~/Downloads/board.zip and rejects any
   other ~/Downloads/board* entry or a ~/Downloads/campaign-council entry,
   whether a file or folder. It queries the unauthenticated public check-runs
   API with `check_name=windows-release-check&filter=all&per_page=100`.
   At least one run is required; every returned run must be for Y, from the
   github-actions app, completed and successful. Pending, failed, cancelled,
   other-app or incomplete paginated results fail with the generic verdict.
   It then compares the downloaded file's SHA-256 and prints exactly one Hebrew
   verdict. Only CAMPAIGN_BOARD_TEST=1 enables CAMPAIGN_BOARD_RELEASE_DOWNLOADS,
   CAMPAIGN_BOARD_RELEASE_API_FILE and CAMPAIGN_BOARD_RELEASE_API_RECORD fixture
   hooks; ordinary runs use ~/Downloads and the public API.
7. Only after the successful Hebrew line and the owner's explicit yes does the
   owner press Publish release in Safari. On mismatch, do not publish and
   delete the draft. Sign out of Safari when the ceremony is complete.

The verifier checks the downloaded copy; it cannot download a private draft
asset. No release-owner token is used or stored by these tools. Rehearse the
Safari download and missing-file handling before the live ceremony.

## Windows installation phases on CI (Job A)

The dispatch-only `windows-install.yml` runs only on a public repository, on
`windows-2025`. `scripts/ci-windows-install.mjs` refuses other platforms and
non-GitHub-hosted execution. Preflight requires Ubuntu-24.04 to be absent;
an existing registration stops the job with `CI_DISTRO_PREEXISTING`, and an
unknown registration state stops it with `CI_PREFLIGHT_FAILED`. After
successful enable-wsl, the driver verifies registration and records ownership
in `RUNNER_TEMP/job-a/distro-registered` for cleanup.

The driver builds the release ZIP at `GITHUB_SHA` and runs the real bootstrap
through a local fake-curl copy. Before enable-wsl, it runs production
`board.ps1 network` without TEST and accepts `ok/NET_CLEAN` or
`ok/NET_INSPECTED`. After `distro`, NET_INSPECTED runs production start/wait ca
and requires `ok/CA_IMPORTED` or `skip/CA_PRESENT`. NET_CLEAN records the fixed
`ca` result `skip/NET_CLEAN` without a product call. Blocked or failed network
results stop the job. Clean hosted runners normally take the skip path. The separate filter variant
below exercises an inspecting root and requires the CA path.
The driver exercises production Windows workers with PowerShell 5.1:
real WSL and Ubuntu provisioning,
public source clone, Linux tools including the official Claude installer,
configuration, doctor and the real Desktop shortcut. The wsl.conf fixture is
appended to the distro's shipped file, retaining its boot/systemd settings;
the check compares original bytes plus fixture plus the board's user lines.
Shortcut uses production `board.ps1 shortcut <name>`, without TEST.
Part 1 proves the launch path up to the doctor gate. Part 2 adds a stand-in
login so the page is fetched from Windows. Every product result is checked
against the protocol and recorded in the job summary. Raw logs stay on the
disposable runner and are not uploaded. The first red step prints a filtered
tail of up to 40 lines per captured file belonging to that step; a step with
no process prints no previous step's files. Launcher output stays private.
On a failed WSL install, Job A prints the recorded exit code, features and filtered output, and runs evidence probes: `--status` unquoted and quoted, the product's own launcher calling `--status`, the online list, a `--web-download` attempt and the list; the product's elevated command is unchanged.
On `fail/CLONE_STAGE_FAILED` from net-probe or clone, Job A uses the product launcher with the saved Linux name and validated getent home to collect two mktemp runs, a stdin install and cleanup, prints bounded JSON-escaped output with Linux identity substitution and runner-home redaction, and records each probe as diagnostic only while keeping the job red.

This does not prove the real release download (windows-release-check and beta
testers cover that), a buyer's UAC prompt, Windows 11 compatibility, real Claude
account authentication, or a successful worker launch on a buyer machine.
A successful CI run now exercises the production background worker launch; A2
runs that launch under its standard Hebrew account. Nothing in Job A reads
`CAMPAIGN_BOARD_CI_RUNNER`: check-windows is not run, and doctor's resource
checks run unsoftened inside WSL. Only bootstrap gets the fake-curl hooks;
phase-test gets only the TEST gate, and every product call keeps CI_RUNNER.
The driver sets WSL_UTF8 and WSLENV only on its own raw wsl.exe calls, never
on product calls or the shortcut launch. Initially no login credential is supplied:
claude-status must return `need-user/CLAUDE_LOGIN`. Doctor must append exactly
one new doctor.log line after the run's baseline and report the existing
`fail/DOCTOR_FAIL` result with only the missing OAuth check failing; stale,
replaced or multiple new reports and other failures are red.

Worker phases run `board.ps1 start <phase>` followed by repeated
`board.ps1 wait <phase>` using the same Bash-tool payload as the buyer guide,
without TEST or a Linux-name argument. Start accepts start/WORKER_STARTED (0),
running/WORKER_RUNNING (30), or an already published accepted terminal result;
wait repeats only on running/WORKER_RUNNING (30). Each phase has the exact
Get-WorkerPhaseTimeout ceiling from the Windows background worker table,
including start time. The worker's internal wait limit is 110000 ms. Each
foreground call uses at most the guide's 600000 ms tool budget (or remaining
phase time), leaving room for process startup around the internal wait.
One-second pauses prevent busy polling; an additional ceiling of
ceil(phase deadline / 1000) waits bounds even a stalled driver clock.
Deadline or iteration exhaustion is CI_WORKER_TIMEOUT. A2's existing 54-minute
controller and the workflows' 60-minute caps can stop earlier than the
worst-case per-phase ceiling; these caps are unchanged.

The shared sequence after distro/conditional CA is source, seed-wslconf,
linux-name, provision, check-wslconf, net-probe, clone, node, python,
claude-install, claude-status, deps, browser, answers-ready, answers, configure,
answers-gone, doctor, shortcut/check, launch-gate, stand-in-login, login-wait, doctor,
launch-board, stop-board. Linux-user is reread before and after provision.
Provision, net-probe, clone, node, python, claude-install, deps, browser,
configure, doctor and login-wait use start/wait; ca does too when inspected.
Linux-name and claude-status retain phase-test.ps1, so that TEST-only file is
still shipped and called for those two foreground checks. Source, network,
distro, enable-wsl, shortcut and the launch checks retain their existing routes.

The driver follows guide step 8 for a fresh installation: production
answers-ready must return need-user/ANSWERS_NONE (exit 10) on the fresh runner;
any other result fails the step (stale state or a fault). Only then the driver
writes the fixed fixture JSON to <state-root>/answers.json and starts configure.
After configure the driver requires that answers.json is gone (configure's
receipt deletes the unchanged file; a leftover fails with CI_ANSWERS_LEFT, so a
swallowed delete failure cannot leave buyer answers behind while CI is green).
No answers appear on argv.
Configure accepts ok/CONFIGURE_OK or ok/CONFIGURE_PRESENT.
Each worker invocation emits exactly one safe evidence line:
`@@ci worker step=<phase> start=<integer> waits=<integer> got=<status>/<CODE>`.
The start field is -1 if no integer exit was captured. Unexpected parsed pairs
are retained; parser, timeout or runner errors use fixed failure codes.
All other terminal acceptance rules are unchanged, including the initial
fail/DOCTOR_FAIL with only claude-oauth failing. After stand-in-login,
login-wait requires ok/CLAUDE_READY and the second doctor requires ok/DOCTOR_OK.

Before creating the shortcut, Job A redirects Desktop to a OneDrive folder
with spaces and Hebrew names (`%USERPROFILE%\OneDrive - דוגמה\שולחן העבודה`). A fresh
PowerShell process verifies the shell Desktop, and the shortcut must be there,
with no duplicate in the original profile Desktop.

The runner uses the exact shortcut command in a background process instead
of first-start's visible independent console. Part 1 requires the launcher
to exit within five minutes at the doctor gate, with a six-minute outer
capture bound, the exact release catalog message and no answer on ports
4310..4319. Every launch-gate outcome emits the safe numeric evidence line
`@@ci launch-gate exit=<int> doctor-text=<0|1> port-answered=<0|1>`; exit is -1
when no integer exit code was captured, and flags record positive observations.
Any other launch-gate outcome is red; launcher stdout stays in a private file.
Only after proving that no-login gate, `stand-in-login` writes a fixed
`.credentials.json` with `ci-stand-in-not-a-token` access and refresh tokens
and Max subscription metadata. It contains no real secret and leaves the real
CLI unchanged. The file is created privately in the board's Claude config
directory, refusing an existing credentials file. `@@ci stand-in-login=ok`
means the real CLI reported loggedIn and Max. The second doctor must return
`ok/DOCTOR_OK` and append exactly one fresh report with no failed checks;
OAuth and Max must both pass. `@@ci doctor-failures=` reports only check IDs.
On 30.11.2026, live-network verification of `claude auth status --json` still
reported loggedIn/max with exit 0. If a future CLI validates this stand-in
online, authentication or doctor can fail and the run goes red.

`launch-board` runs the same stored shortcut command. Windows probes ports
4310..4319 concurrently with a five-minute deadline, then fetches the chosen
board again; both responses must be HTTP 200 with the known board markers.
An early launcher exit, including during the second fetch or browser wait,
is red and emits `@@ci launch-board exit=<int>`. A launcher found exited when
stop-board begins is also red (`CI_LAUNCH_EXITED`), never stop evidence.
Success emits `@@ci board-port=<port>` and `@@ci browser=opened|url|none`.
Browser evidence may take another 15 seconds and is not a pass condition.
Once the launcher has been started, on completion or failure, `@@ci launch-board-text doctor=<0|1> timeout=<0|1>
failed=<0|1> ports=<0|1> already_starting=<0|1> opened=<0|1> url=<0|1>
keep_open=<0|1>` is one public line matching release catalog text privately.
On `CI_HTTP_TIMEOUT`, one `@@ci board-probe 4310=<int> ... 4319=<int>` line
records the last probe round's HTTP statuses (0 for no captured status).
No launcher text, credentials, auth JSON or home paths are printed.

`stop-board` records taskkill's exit code and polls the port for up to 30
seconds even if killing fails. `@@ci stop-after-kill taskkill-exit=<int|-1>
port-answered=<0|1>` is one line; -1 means no integer kill exit was captured.
Any HTTP response counts as answered, even if discarding its body fails.
A missing or invalid pid emits `@@ci stop-after-kill=skipped`; an unexpected
stop action failure emits `@@ci stop-after-kill=failed` without a port claim.
Stop evidence does not fail the job.

Part 2b runs `preview-fixture` after `stop-board` and before cleanup. The
driver starts a hidden, background `wsl.exe` as the saved Linux user with
an empty Linux environment, sources the same saved environment as the
stand-in login, reads `boardRoot` from install-state.json, and resolves the
installed Node through `cb_tools_node_path`. It reads PREVIEW_PORT through
`install/lib/finish.mjs preview` from the installed `.env.local` (default
4322). NODE_OPTIONS and NODE_PATH are empty. A fixed ASCII TEST-only module
is passed to that Node with `--input-type=module -e`, in the installed board
root. No Windows path or buyer text is inserted in the module.

The module uses doctor's `importTypeScriptModule`, `loadRelevantEnvironment`
and the canonical `loadClientProfile` to obtain `landing.workspacePath`.
It calls the product's `runLandingBuild` and `startPreviewServer` with that
workspace as both source and dependency workspace. The build helpers live
in `orchestrator/landingBuild.ts`, also used by the preview server, so the
plain Node loader does not encounter the former stage-build/preview import
cycle. `runStage5LpBuild.ts` retains its existing exports, and the client
packager requires the new module. The build uses the
product's offline bubblewrap sandbox, and the production preview uses its
loopback-server namespace and relay. The fixture neither changes buyer
landing capabilities nor writes platform-acceptance.json. Main already has
`linuxLanding: true`. No new
CAMPAIGN_BOARD_* hook is passed to any product command.

Private complete lines record the Linux process PID (`@@fixture pid=<int>`),
selected port, completed build, and completed server start. The fixed
`@@fixture ready` line follows an in-Linux HTTP 200 from
`http://127.0.0.1:<PREVIEW_PORT>/` (ten-second request timeout). The driver waits at most
five minutes (four minutes for build/setup plus the server's 60 seconds),
checking for an early process exit on every poll and reading stdout once
more at the deadline. After Linux readiness, Windows polls
`http://127.0.0.1:<PREVIEW_PORT>/` for up to 60 seconds, checking process
liveness each round, with requests bounded by two seconds and the remaining
budget and sleeps of at most one second. The first 200 with all markers
is followed by a strict second fetch with a ten-second timeout.
Both must return 200 with `<html`, `/_next/`, and the template's literal
UTF-8 heading `סביבת דפי הנחיתה מוכנה`. Process exit during either response
is red. Success emits `@@ci preview-port=<int>` and
`@@ci preview-fixture=ok`.

Any fixture failure emits one safe line:
`@@ci preview-flags setup=<0|1> built=<0|1> started=<0|1> ready-line=<0|1> answered=<0|1> status=<int>`.
Setup means the `@@fixture port=` line was seen. Built means the build completed, started
means the preview start completed, ready-line means the full exact line
was seen after Linux HTTP 200, and answered means the most recent Windows
verification attempt received an HTTP response.
Status is the most recent verification attempt's HTTP status, or 0 if none
was captured for that attempt. A build failure therefore has built=0; a
server start failure after a successful build has built=1 and started=0.
All stdout, stderr, build output and sandbox profiles remain private;
`diagnosticFiles` returns `[]` for this entire step, including stop calls.

The module has a ten-minute total lifetime and calls `stopPreview` and the
product child-process shutdown on SIGTERM. Its signal handlers register after
childProcessRegistry imports: the registry waits on the shared shutdown promise
first, so its exit code wins (143 for SIGTERM, 130 for SIGINT); the fixture
handler still aborts the build and calls stopPreview synchronously.
On success or failure, the driver sends
`wsl.exe -d Ubuntu-24.04 -u <name> --exec /usr/bin/kill -TERM <pid>`
when the reported Linux PID is validated as an integer from 2 through
2147483647. This signals the Linux fixture and its product cleanup. It then
taskkills the Windows wsl.exe host tree when its Windows PID is available;
taskkill alone does not deliver Linux SIGTERM. Each stop command has a
ten-second bound. It polls the known port from Windows for up to 30 seconds. `@@ci preview-stop port-answered=<0|1>` records only
stop evidence; any HTTP response counts, even if discarding the body fails.
Zero means no response was observed (also when no valid port was obtained),
not proof that Linux descendants stopped. Distro cleanup remains the final
backstop. Stop evidence does not change the fixture result. The workflow
timeout remains 60 minutes.

`RESTART_REQUIRED` is also a red installation finding because this runner
cannot restart. Cleanup terminates only Ubuntu registered by this job, as
recorded in the job folder, and never unregisters it.

### Job A with a simulated HTTPS-inspecting filter

`windows-install-filter.yml` is dispatch-only and public-repository-only, with
pinned actions, `windows-2025`, and a 75-minute timeout. It invokes
`node scripts/ci-windows-install.mjs --filter`. The fixture lives in
`scripts/ci-windows-filter.mjs`; the shared driver supplies small mode and
measurement hooks. Product networking and trust code are unchanged.

After preflight and ZIP preparation, before bootstrap:

1. Read `install/endpoints.txt`, deduplicate `both` and `windows` hosts, and
   cache their upstream A records. `Resolver.resolve4` bypasses hosts; failed
   system DNS queries retry with `1.1.1.1` and `8.8.8.8`. TLS attempts each cached
   address with the original hostname. Unresolved hosts fail with `FILTER_DNS`.
2. Elevated PowerShell creates a private runner-owned directory, a one-day RSA
   CA named `Campaign Board CI Filter Root`, and a twelve-hour server leaf with
   manifest-derived SANs. The root has CA basic constraints and CertSign/CRLSign
   usage, with a non-exportable key. Its public certificate enters LocalMachine
   Root; a real `Test-Path` store check supplies `root-trusted`.
   The leaf uses `-KeyExportPolicy Exportable`. `GetRSAPrivateKey` must return
   RSACng or setup fails with `FILTER_KEY_UNSUPPORTED`. `Pkcs8PrivateBlob` and
   `leaf.RawData` travel as base64 PKCS#8 DER and certificate DER through the
   anonymous stdout pipe. Node uses `crypto.createPrivateKey` and
   `crypto.X509Certificate`, converting to PEM in memory for its TLS API and
   zeroing the decoded DER key buffer. No PFX or password is used. Private key
   material never enters argv, environment, files, capture logs or evidence.
   Cleanup records contain only thumbprints, CNG container names, owner process
   identity and markers. Setup refuses pre-existing fixed certificate subjects
   and records key container ownership before creation, so cancellation between
   key/certificate creation and the thumbprint write remains recoverable.
3. Start `tls.createServer` on `0.0.0.0:443`. Missing or unlisted SNI is refused.
   Each accepted connection opens independently verified upstream TLS using
   Node's public roots, then pipes bytes with backpressure. HTTP/1.1 is the only
   ALPN protocol on both sides: this is a known difference from real filters,
   and HTTP/2-only clients and HTTP/2-specific behavior are not covered.
   Count only application sessions after upstream verification. Classify the
   client address: loopback or a runner address is Windows; an address in the
   observed WSL eth0 subnet is WSL; anything else is unknown. The source is
   evidence only: sessions from ANY source satisfy Linux phases and appear in
   final session evidence (see step 2 below for why). Bounds are
   30-second idle timeouts, ten-second upstream handshakes, 50,000 lifetime
   connections, 256 active clients and a 70-minute fixture lifetime.
4. Select a default-route IPv4 address and allow inbound TCP 443 with the fixed
   Windows rule `CampaignBoard-CI-Filter-HTTPS`. Save the interceptor address for
   the later WSL rule setup. No Hyper-V Block rules are installed at this point.
5. Append only marked hosts lines and a marked separator, mapping every listed
   host to the interceptor. Existing owned rule names, markers or conflicting
   host entries cause refusal. Flush DNS and require Windows resolution to
   return only the interceptor address for every host.

After `distro`, before `ca`, run a controlled differential check inside WSL:

1. Require `getent ahosts` for every host to return exactly the interceptor IPv4
   address and connect to its port 443 within eight seconds. Mapping/connectivity
   failure is `FILTER_WSL_UNREACHABLE`. Before applying any fixture WSL Block
   rules, a direct TCP connection to the cached `github.com` IPv4 on port 443
   must succeed; otherwise fail with `FILTER_EGRESS_CONTROL`.
2. Require the Hyper-V rule create/query/remove and VM-setting cmdlets; missing
   support is `FILTER_EGRESS_UNSUPPORTED`. For WSL creator
   `{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}`, create outbound TCP Allow rule
   `CampaignBoard-CI-Filter-WSL` to the interceptor. Create outbound Block rules
   `CampaignBoard-CI-Filter-WSL-TCP` and `CampaignBoard-CI-Filter-WSL-UDP` on
   remote port 443 for all IPv6 (`::/0`) and all IPv4 except the interceptor,
   written as 32 network prefixes (`a.b.c.d/n`, the complement of one /32), so
   Block cannot override its Allow. If a Block rule is refused with IPv6
   included, it is retried once IPv4-only (evidence `v6=0`); then the after-probe
   must also show no IPv6 inside WSL (kernel without IPv6, or a successful empty
   `ip -6 route show default`); a failed query or a route is `FILTER_EGRESS_V6`.
   A refused rule prints one line per attempt:
   `@@ci filter-hyperv-rule rule=<allow|tcp|udp|tcp4|udp4> fqid=<id> hresult=<int> native=<int> cim=<int>`,
   where the id (whitespace as `_`) is kept only in a known shape (`HRESULT_0x<hex>`,
   `Windows_System_Error_<n>` or letters only, then `,New-NetFirewallHyperVRule`),
   else `other`; any other reply prints `rule=unknown`. A failure while creating the rules is `FILTER_HYPERV_RULE`. If the
   WSL VM firewall setting reads `False`, record that and enable it (cleanup
   restores `False`). Then read back the WSL VM setting and the three rules from
   ActiveStore as EVIDENCE ONLY:
   `@@ci filter-egress-policy setting=<0 false|1 true|2 other|3 unreadable, +10 after enabling> rules=<found 0-3> enforced=<EnforcementStatus OK 0-3> matched=<exact filters 0-3>`
   (out-of-range values print -1). These values vary by Windows build (the
   first real run on windows-2025 failed a strict read-back), so they never
   decide the job: step 3's probe is the proof. Refresh Windows IPv4 addresses now, after the
   WSL adapter exists. A source inside the WSL subnet (including the vEthernet
   gateway) is classified WSL, loopback and other host addresses Windows. The
   classification is EVIDENCE ONLY: on windows-2025, WSL NAT presents Ubuntu's
   connections with a Windows host address (run 46579586712: net-probe's 15
   sessions all classified windows, wsl=0). Measured phases therefore count
   sessions from any source. This stays sound because the egress proof shows
   Ubuntu can reach HTTPS only through the interceptor, and no Windows process
   contacts these hosts during the measured Linux phases.
   Per-source totals print as `@@ci filter-sources wsl=<n> windows=<n> unknown=<n>`
   at teardown and on any FILTER_BYPASSED.
3. Retry the same cached upstream IP on TCP 443 three times, each with an
   eight-second bound. Any success is immediately `FILTER_EGRESS_OPEN`. After
   all three failures, TCP port 80 on that same IP must succeed; otherwise fail
   with `FILTER_EGRESS_CONTROL`. Only this controlled outcome can emit
   `egress-blocked=1`. Private probe replies distinguish `FILTER_EGRESS_OPEN`
   from `FILTER_EGRESS_BLOCKED` on separate lines.
4. Read the first WSL eth0 IPv4 subnet using `head -n1`, independently of the
   blocked result. A missing or invalid subnet fails with `FILTER_WSL_SUBNET`.
   It cannot be mistaken for an open-egress result.

The before command has a thirty-second bound and the after command has a
forty-five-second bound (three HTTPS attempts plus the HTTP control). Linux
hosts and networking settings are not edited to make checks pass.
The Windows worker installs Ubuntu with `wsl --install --no-launch`.
Between distro creation and this check, the driver records distro ownership,
then `board.ps1 distro` only reads `/etc/os-release` and executes `/bin/true`
(with bounded first-run retries). No Linux-side download command runs during
this interval. The next product phase is `ca`; all Linux download phases follow
rule installation and its controlled proof.
PowerShell and wsl.exe fixture calls strip inherited CAMPAIGN_BOARD hooks,
WSLENV and WSL_UTF8 like the driver, adding only the CI marker and explicit WSL
UTF-8/no-forwarding settings; the Linux command runs through `env -i`.

Microsoft documents the [Hyper-V rule API for Windows Server 2025](https://learn.microsoft.com/en-us/powershell/module/netsecurity/new-netfirewallhypervrule?view=windowsserver2025-ps)
and [WSL NAT and Hyper-V firewall integration](https://learn.microsoft.com/en-us/windows/wsl/networking).
These support trying this mechanism; they do not prove enforcement on the
specific hosted runner. There is no established NAT incompatibility requiring a
fallback here. Missing or disabled policy, failed controls, and successful
direct-connect probes after blocking all fail closed.
A live dispatch must still validate the rules, including UDP and IPv6 coverage.
The differential reach probe samples one upstream TCP IPv4; it is not a packet trace
of every address/protocol. The fixture constrains WSL port 443, not arbitrary
ports, HTTP, Windows-wide egress or every possible tunneling mechanism.

Require `network` -> `ok/NET_INSPECTED` and `ca` -> `ok/CA_IMPORTED`. Each measured
phase accepts only its fresh success pair, never `skip/*_PRESENT`, even when a
cached tool fetches metadata. Unexpected results retain the product phase/code
and are labeled `unexpected/<status>/<code>` in CI evidence. Fresh WSL-only
counter snapshots immediately before the worker start and after its terminal wait
(the whole start/wait cycle) require:

| Phase | Result | Required new sessions |
| --- | --- | --- |
| net-probe | ok/NET_OK | Every manifest host, independently |
| clone | ok/CLONE_OK | github.com (the product fetches over HTTPS) |
| node | ok/NODE_OK | nodejs.org |
| python | ok/PYTHON_OK | pypi.org or files.pythonhosted.org |
| claude-install | ok/CLAUDE_INSTALLED | downloads.claude.ai |
| deps | ok/DEPS_OK | registry.npmjs.org |
| browser | ok/BROWSER_OK | cdn.playwright.dev or playwright.download.prss.microsoft.com, and storage.googleapis.com (the Chrome for Testing payload after the 307) |

Earlier probes, Windows traffic and unknown sources cannot satisfy these
requirements. Missing traffic is `FILTER_BYPASSED`. A redirect to an unlisted
payload host must fail in the product phase, retaining its code (for example
`browser/fail/BROWSER_FAILED`), even if the first intercepted request increments
a counter. In particular, storage.googleapis.com is absent from the current
manifest; a Playwright redirect there is an endpoint-list product finding for a
separate change, not something this fixture permits or fixes. Other Job A parts
1 and 2a remain, including configuration, both doctor gates, stand-in login and
shortcut launch. A final interceptor health check follows board launch; part 2b
preview is skipped. Failure diagnostics use the same Job A `redactTail` policy
as normal mode, including diagnostic file tails. Runner addresses, the throwaway
root's fixed subject and runner temporary paths are disposable CI values.
Private key bytes, base64 key material and leaf DER travel only on the private
setup stdout pipe, which is never routed through capture or diagnostic tails.

The following `@@ci filter` evidence lines use fixed words, codes and integers only:

```text
@@ci filter root-trusted=1 hosts=<n>
@@ci filter root-trusted=1 hosts=<n> wsl-reach=<0|1> egress-blocked=<0|1>
@@ci filter-check step=<net-probe|clone|node|python|claude-install|deps|browser> code=<FILTER_OK|FILTER_BYPASSED>
@@ci filter-sessions host=<index> n=<WSL-session-count>
@@ci filter-cleanup code=<FILTER_CLEAN|FILTER_CLEANUP_FAILED>
```

Setup omits reachability until it is checked. Host indices are one-based
non-comment endpoint-entry indices, including mac-only entries in numbering;
duplicates use their first eligible index. Addresses, key material, payloads,
paths and thumbprints never enter evidence.

Normal cleanup runs Job A cleanup, then cancels and awaits outstanding fixture
commands before inspecting state. It emits evidence, restores hosts and
firewall rules, stops interceptor sockets/listener, and removes both certificates
from LocalMachine Root/My/CA, deleting private keys from My. Hosts cleanup
preserves unrelated bytes, BOM and comments. It re-reads hosts to check the marker
is gone, re-queries every owned firewall name, and checks all six certificate
store paths after removal. Any failure reports `FILTER_CLEANUP_FAILED`, attempts
remaining stages and retains ownership records for external retry. Only complete
success deletes the private directory. SIGINT, SIGTERM and the lifetime bound use
the same teardown and exit unsuccessfully; the path removes signal listeners and
coalesces overlapping teardown requests. Cancellation requests child termination
and waits for process close, not just the kill request, before removing state;
no subsequent setup command can start after cancellation. Cleanup also recovers
certificates by the reserved subjects and deletes owned CNG containers when
interruption prevented the certificate or thumbprint from being persisted. The workflow's always-cleanup invokes
`node scripts/ci-windows-filter.mjs --cleanup` even when board cleanup fails.
External cleanup restores redirection before stopping the recorded Node owner,
checking PID, process name and start ticks; certificates are removed last.
The distro is not unregistered.

Tests cover generated ASCII PowerShell, DER loading using test-time OpenSSL
credentials, byte-identical hosts round trips (CRLF, LF, missing final newline,
BOM), source classification, baseline/delta subtraction, actual product phase
ordering, cached results, injected product-failure propagation, controlled
before/after probes, IPv4 exclusion edges, slow-child signal/lifetime paths,
cleanup success/failure and cleaned environments using injected processes.
Listener tests cover verified TLS piping, SNI refusal, upstream trust, counting,
idle timeout and connection limits. OpenSSL absence skips certificate-dependent
tests; listeners require local socket permission. Actual Windows PowerShell 5.1
key export, Hyper-V enforcement, WSL reachability and full filtered installation
still require a hosted Windows dispatch. A red product result is a separate
product finding, never a reason to weaken fixture assertions.

### Windows A2 feasibility probe

`windows-a2-probe.yml` is dispatch-only on public GitHub-hosted Windows runners.
Its public output is limited to `@@a2 step=<fixed-name> ok=<0|1> code=<integer>`
and one `@@a2 summary` line; raw output and credentials are never published.
Codes -1, -2 and 124 mean unavailable evidence, a failed prerequisite and timeout.
`groups-only-users` is a separate observation; enumeration failure does not
invalidate account creation. `profile` observes an existing non-ASCII profile
path separately from logon success. Early WSL checks are named
`*-wsl-status-before-install`; a non-zero `*-wsl-list` is expected with no distros.

Summary fields: `start-process` and `schtask` mean the corresponding logon
returned the expected SID and usable LOCALAPPDATA; `wsl-status` means the chosen
method's fresh `wsl --status` succeeded after runner export; `import` means the
second user imported the successfully exported archive; `run` means import,
`/usr/bin/true` and the exact printf output all succeeded. Failed export skips
import, and failed import skips run/printf, with code -2. Observation failures do
not fail the driver; driver/cleanup errors do. Step deadlines total 2420 seconds; timeout cleanup adds overhead and may exceed
the controller cap. The 41-minute controller cap, five-second kill grace and
25-second parallel cleanup bound the probe at 41:30, excluding setup overhead,
within the 45-minute workflow budget.

### Windows installation under a Hebrew account (Job A2)

`windows-install-a2.yml` is dispatch-only, public-repository-only, uses the same
pinned checkout/setup-node actions as Job A, and runs on `windows-2025` with a
60-minute job timeout. Invoke `node scripts/ci-windows-install.mjs --a2`. Other
argument combinations are refused. The driver requires Windows, GitHub Actions,
a GitHub-hosted runner, valid repository/commit pins and fresh runner storage.
It reuses Job A's orchestration, literal product commands, protocol parser,
release builder, bootstrap fake-curl, shortcut validation and stand-in login.

One long-lived PowerShell controller creates the real local account named
`דנה כהן`, with membership in Users only. It generates a random SecureString
password in process and retains the PSCredential there through cleanup. The controller uses no scheduled task or plaintext password conversion, and
there is no password in Node, argv,
environment, files or logs. Its request protocol consists only of an increasing
integer ID, a fixed step name and an integer timeout. An ASCII stop marker asks
for cleanup. Scripts are generated before startup; the account has read/execute
access to them and write access only to shared capture files and its own profile.
The controller owns request/result files, so the second user cannot replace
commands or acknowledge requests. No caller-supplied command text is evaluated.
Worker requests are fixed start-<phase> and wait-<phase> tokens. The generated
per-user script stores Job A's exact productCommand text in a single-quoted
PowerShell literal, converts it to UTF-16LE base64 with Text.Encoding.Unicode,
and invokes PowerShell with -EncodedCommand. This preserves embedded double
quotes across Windows PowerShell 5.1 native argv processing. The product's CIM
launch and limited scheduled-task fallback are exercised as that standard user;
this does not change the controller's credential handling.

Every product command and per-user check starts through
`Start-Process -Credential -LoadUserProfile`. Each worker checks its SID, actual
Windows username, Hebrew profile path including the space, and LOCALAPPDATA under
that profile. Before any product or compiler runs, it resolves USERPROFILE from
HKLM ProfileList using the verified SID, derives HOMEDRIVE/HOMEPATH, reads
LOCALAPPDATA/APPDATA from the loaded HKCU User Shell Folders key, and reads
TEMP/TMP from HKCU Environment (falling back to that user's LocalAppData/Temp
only when absent). Registry values are read without automatic expansion, then
expanded after the corresponding profile variables have been corrected. Both
temporary paths must resolve under the user's own profile and are created there;
unresolved or external paths fail the fixture. The worker returns a numeric
identity/environment result; Node validates it and prints only
`@@ci a2-env temp-user=<0|1>`, requiring 1. The controller still uses
`-LoadUserProfile`; no product inherits the controller's profile variables.
The worker removes inherited installer hooks and applies exactly Job A's
product hook allowlist: CI_RUNNER, TEST only for bootstrap/phase-test, and the two
fake-curl settings only for bootstrap. No Windows-name override is used. WSL_UTF8
and WSLENV are set only for the driver's raw WSL probes, never product commands.
The account's own registry, state files, release directory, shell Desktop and
WSL registration are used throughout; the product exercises its normal
`\\wsl.localhost` transfers and Hebrew messages.

A2 uses the same bounded start/wait loops and fixed worker evidence lines
documented for Job A above. The sequence and accepted results are:

1. Check identity and absence of Ubuntu-24.04 for both runner and account; build
   and stage the pinned release under the account; bootstrap `ok/BOOT_OK`;
   production network `ok/NET_CLEAN` or `ok/NET_INSPECTED` twice. The second call must return the same
   accepted pair and exercises replacement of the existing private record;
   any failure stops before import and retains the normal failure evidence.
2. Runner install `wsl --install -d Ubuntu-24.04 --no-launch --web-download`,
   runner export to an atomically published archive, then account import
   `wsl --import Ubuntu-24.04 <its LOCALAPPDATA destination> <archive> --version 2`
   and root `/usr/bin/true`. Each command must exit zero. Registrations stay
   separate. Neither account may have the distro before this experiment.
3. Product enable-wsl must return `skip/WSL_PRESENT`. With a usable registered
   distro, `board.ps1` takes this branch before the administrator check. An
   elevation attempt, WSL_ENABLED, ADMIN_REQUIRED or restart request is red.
   Distro must return `ok/DISTRO_OK`; `need-user/DISTRO_FIRST_RUN` is accepted
   for at most three retries, five seconds apart, with the fourth call requiring
   DISTRO_OK. The product checks registration state 1, WSL version 2, Ubuntu 24.04
   and a successful root probe. WSL_MISSING, WORKER_PENDING and all failures are red.
4. On NET_CLEAN record CA `skip/NET_CLEAN`; on NET_INSPECTED run start/wait ca
   accepting `ok/CA_IMPORTED` or `skip/CA_PRESENT`. Then source `ok/SOURCE_SAVED`; seed the shipped wsl.conf;
   linux-name `ok/LINUX_NAME_SAVED`; provision `ok/WSLCONF_UPDATED` or
   `skip/WSLCONF_PRESENT`; reread the selected Linux name and compare wsl.conf
   bytes. Hebrew is not a valid Linux name, so the product's normal candidate
   selection tries board, board2 through board9. This fresh-account fixture must
   select exactly `board`, both before and after provision. An invalid token
   exposes length only; any other name fails without being printed.
5. net-probe `ok/NET_OK`; clone `ok/CLONE_OK` or `skip/CLONE_PRESENT`;
   node `ok/NODE_OK` or `skip/NODE_PRESENT`; python `ok/PYTHON_OK` or
   `skip/PYTHON_PRESENT`; claude-install `ok/CLAUDE_INSTALLED` or
   `skip/CLAUDE_PRESENT`; claude-status `need-user/CLAUDE_LOGIN`;
   deps `ok/DEPS_OK` or `skip/DEPS_PRESENT`; browser `ok/BROWSER_OK` or
   `skip/BROWSER_PRESENT`; production answers-ready `need-user/ANSWERS_NONE`
   (guide step 8 on a fresh account); then write fixture answers to the
   account state root; configure `ok/CONFIGURE_OK` or `ok/CONFIGURE_PRESENT`;
   then the account's answers.json must be gone (configure's receipt deletes
   the unchanged file; worker token ANSWERS_LEFT, exit 118).
6. Fresh doctor baseline; doctor `fail/DOCTOR_FAIL`, with exactly one appended
   report whose only failed check is claude-oauth. Create and check the actual
   unredirected `<account profile>/Desktop`; shortcut `ok/SHORTCUT_CREATED` or
   `skip/SHORTCUT_PRESENT`, with the catalog filename and System32 wsl.exe target.
7. Run the stored shortcut command as the account. Require exit 20 within five
   minutes, the release's exact Hebrew doctor-gate message, and no HTTP answer
   on ports 4310..4319 in that user's session. Then install the fixed stand-in
   credentials, require the real CLI's loggedIn/Max result, run start/wait
   login-wait for `ok/CLAUDE_READY`, and rerun doctor for
   `ok/DOCTOR_OK` and one fresh report with OAuth/Max passing and no failures.
8. Launch the stored shortcut as the account, preserving its PID and creation
   time. Require a live launcher and two HTTP 200 responses with the board's
   Hebrew/RTL root, font and Next.js markers. First allow five minutes for
   Invoke-WebRequest in the account's session, with no redirects and the same
   markers twice. Emit `@@ci a2-fetch-user=1` on success (0 on failure, which
   fails the job). Only after that confirmation, probe from the runner for
   30 seconds and require a second matching response. Emit the independent
   `@@ci a2-fetch-runner=0|1` result and the verified user-session port. Runner
   reachability is diagnostic; user-session reachability is required. A launcher
   that exits before stopping the board fails the run. Release-catalog launcher
   and browser text is matched privately and exposed only as fixed numeric
   flags and opened/url/none. Stop evidence records taskkill's numeric exit and
   whether the account's board ports still answer within 30 seconds. The optional preview
   fixture is skipped (`@@ci a2-preview=skipped`) to reserve the 60-minute budget.
9. Stop the board and clean up. Only registrations absent before this job's own
   install/import attempt may be terminated, including partial registrations.
   Never unregister anything. The runner registration remains the runner's;
   the disposable account may remain. Final cleanup codes are numeric evidence.
   Missing completion evidence, forced controller shutdown, or a nonzero
   cleanup code fails the job even if installation succeeded.

All product phase bounds remain Job A's bounds, capped by the aggregate budget.
The controller accepts work for at most 52 minutes. User launches run in bounded
in-process runspaces, so a blocked Start-Process can be cancelled without losing
its credential. Worker PID cancellation prevents a late launch from doing work.
PID-file cancellation validates the account SID, powershell.exe image and
creation time before killing; skipped targets are recorded privately.
Node has a 54-minute controller watchdog, a five-second taskkill bound and
a further five seconds to confirm direct-kill fallback termination;
normal close reserves up to 90 seconds for credential-owned cleanup (user cleanup
45 seconds plus cancellation overhead, runner terminate 30 seconds). Controller
shutdown does not wait on abandoned runspace threads. Workflow setup shares the
remaining six minutes. Exhausting any bound is a failure, not a skipped phase.

Public driver output is only fixed `@@ci` words/codes and integers, plus the
fixed Linux-name token `board`. Strictly parsed unexpected phase pairs are
reported as `result=unexpected/<status>/<CODE>` before failure; worker failures
use numeric exits (101-118 for fixed worker tokens, 124 for timeout/cancel,
125 for an unclassified failure). Raw product `@@board` lines, host lists,
usernames, paths and Hebrew text are never forwarded. A2 disables raw-tail
diagnostics instead of extending Job A's runner-home redactor to another home. No raw log,
artifact or second-account summary is published. Test coverage exercises the
injected orchestration/controller, generated PowerShell boundaries, workflow
pins and archive privacy scanner; actual secondary logon, ACL inheritance,
import and cross-session forwarding still require a real public Windows run.


#### A2 unexpected-failure evidence

Immediately after a parsed product `fail/<CODE>` that is not accepted for that
call (including `fail/ENTRY_STATE`), A2 requests `a2-evidence` before cleanup.
The expected first `fail/DOCTOR_FAIL` does not trigger it. Successful calls,
need-user results, action failures and malformed protocol output do not trigger
it. The original result remains red even if evidence succeeds, fails or times
out. At most one pair of evidence runs is allowed per installation, guarded by
both the driver and controller. Each process is capped at 120 seconds within
the existing aggregate budget; cancellation and cleanup retain their existing
bounds. A failed user probe still permits the runner comparison.

The fixed ASCII `evidence.ps1` is installed before the controller starts. Fixed
`evidence-<phase>` requests launch the usual worker through the controller's
`Start-Process -Credential -LoadUserProfile`, preserving profile resolution and
product environment rules. `runner-evidence-<phase>` launches the same script
under the runner token with `-Runner`. Before the controller starts, Node checks
that GITHUB_WORKSPACE's HEAD equals GITHUB_SHA and stages committed library,
message catalog, endpoint and root-certificate blobs from that commit into
`runner-evidence/CampaignBoard` beneath the controller directory. The controller's
ACL grants only the runner, Administrators and SYSTEM write access before any
worker request. A generated current.json and hashed manifest describe this
minimal snapshot; zipSha256 is a syntax-only zero placeholder, since no archive
is consumed. The runner pins library selection to GITHUB_SHA and uses this
protected state, retaining its own profile, TEMP and certificate stores. It never
loads the second account's code or state. This is an isolated administrator
baseline, not a reproduction of the user's existing state or parent ACL.
The user probe continues to load its own CURRENT release and installed state.

Both probes dot-source native.ps1, entry.ps1, phases.ps1 and network.ps1 in
board.ps1 order. Separate try/catch steps expose state-root resolution and pointer
read/validation. No supplemental entry lock is opened: network completes before
the lock preamble, and other phases must not mutate the real phases folder.
Token facts use GroupSid and DenyOnlySid claims (WindowsIdentity.Groups omits
deny-only groups on .NET Framework). `admin` includes filtered administrators;
`elevated` is enabled Administrators membership via WindowsPrincipal.IsInRole.
Together these distinguish standard users, filtered admins and elevated admins;
`elevated` is not a general TokenElevation query for arbitrary non-admin tokens.
The owner of a fresh temporary file directly in the state root is classified
relative to the executing identity as user, admins or other. Facts require no
Add-Type and print before compilation. Independent `AddTypeTrivial`,
`AddTypeNetworkProbe` and `AddTypeNative` steps then compile a trivial C# type
and call the product Initialize-NetworkProbe and Initialize-NativeJob functions.
These run for every failed phase, under both user and runner identities, before
phase-specific mutation checks. Each call has its own catch and a child-scope
Add-Type wrapper calling the qualified cmdlet with the original source/defaults,
`-ErrorVariable` and suppressed error output. One failed compilation does not
prevent the others. The wrapper is discarded after each call; no product source
or installed function is changed.

Each compilation also emits compiler numbers and TEMP facts. CodeDOM ErrorNumber
fields and compiler diagnostic numbers extracted locally from error text are
allowlisted by `^CS[0-9]{4}$`, deduplicated, capped at five, and joined with commas;
`none` means no allowed number was captured, not compilation success. TEMP facts
report whether a unique file could be created and written in GetTempPath, whether
that resolved path is ASCII, and whether it is under the executing account's
profile. Scratch files are deleted in finally. The runner keeps its own compiler
TEMP, even while LOCALAPPDATA is redirected to the protected evidence snapshot.
Paths, source and compiler messages are never printed.

The user probe additionally runs `AddTypeTrivialShortTemp`,
`AddTypeTrivialAsciiTemp` and `AddTypeViaProductHelper`, each with a distinct
trivial type name. The first uses the existing TEMP folder's FSO ShortPath only
when ASCII and present. The second creates a fresh ASCII folder under the
probe's writable `shared` scratch area. Each restores TEMP/TMP in finally;
only its own scratch files and empty directory are removed, without recursion.
The third calls the product Invoke-BoardAddType with the original user TEMP.
Each emits `ok`, `short-ascii` and `short-exists` as 0 or 1 alongside the compiler
facts. Short-path facts describe the original TEMP alias for all three variants.
Missing prerequisites report ok=0. The runner does not run these variants or
access the user's writable compiler scratch. None of the probes changes the
product's installed files or its subsequent environment.

For network the probe checks Get-PhaseReleaseData, Get-NetworkHosts,
Initialize-NetworkProbe, Get-NetworkObservation and Get-NetworkDecision. Separate
`GetEntryOptionalField` and `GetBoardMessage` steps reproduce Complete-Board's
Hosts extraction and message formatting for the resulting code; a separate
`GetBoardErrorMessage` checks ENTRY_STATE formatting. Returned messages are
suppressed. It then
creates a unique `a2-evidence-test-<guid>` scratch directory under the state root
and tests create, Set-NetworkPrivateFile, WriteAllBytes, Move, replacement-file
creation/ACL/write, destination ACL and Replace individually. ACL failure does
not hide later independent filesystem results. It also calls the actual
Write-NetworkPrivateBytes twice to exercise its Move and Replace branches.
One additional `WriteNetworkPrivateBytesStateRoot` probe writes a unique
`.a2-evidence-TEST-<guid>.bin` directly in the state root and deletes it in finally.
Save-NetworkRecord receives the observed data only after a successful decision;
existing network.json/filter.pem are copied into scratch, and a child-scope
Get-EntryRoot redirects that call exclusively to the scratch records directory.
Missing observation or unsuccessful decision emits a fixed
`SaveNetworkRecordSkippedObservation` or `SaveNetworkRecordSkippedDecision`
step. Other failed phases receive the shared state/release/token checks and
`SkippedMutating ok=1`, indicating an intentional omission of installation mutations.
Scratch deletion is attempted in finally; timeouts may leave private scratch
files on the disposable runner. Installed network.json/filter.pem are untouched.

Only these public evidence forms are permitted (runner adds ` runner=1`):

```text
@@ci a2-evidence step=<phase> fn=<fixed-name> ok=<0|1> type=<type-or-none> hresult=<int> line=<int> file=<native|entry|phases|network|board|evidence|other>[ fqid=<id>][ runner=1]
@@ci a2-evidence admin=<0|1> elevated=<0|1> default-owner=<user|admins|other>[ runner=1]
@@ci a2-compiler step=<phase> fn=<AddTypeTrivial|AddTypeNetworkProbe|AddTypeNative> cs=<none|CSdddd[,CSdddd...]> temp-writable=<0|1> temp-ascii=<0|1> temp-under-profile=<0|1>[ runner=1]
@@ci a2-compiler step=<phase> fn=<AddTypeTrivialShortTemp|AddTypeTrivialAsciiTemp|AddTypeViaProductHelper> cs=<none|CSdddd[,CSdddd...]> temp-writable=<0|1> temp-ascii=<0|1> temp-under-profile=<0|1> ok=<0|1> short-ascii=<0|1> short-exists=<0|1>
@@ci a2-evidence truncated=1
```

Exception type is the innermost .NET full name, allowed only by
`^[A-Za-z0-9_.]{1,120}$`, otherwise `none`. FullyQualifiedErrorId is included
only if it matches `^[A-Za-z0-9_.,]{1,120}$`. HRESULT is a signed Int32; line is
the ErrorRecord's nonnegative script line number. `file` maps InvocationInfo.ScriptName
by fixed basename only (native.ps1, entry.ps1, phases.ps1, network.ps1, board.ps1,
evidence.ps1), with `other` for unknown or absent names. For product
`throw '<CODE>'`, fqid equals that thrown code; arbitrary exception messages
are never copied. No message, stack trace,
source text, path, host list or username is emitted. Missing prerequisites and
failure-dependent skips use `ok=0 type=none hresult=0 line=0 file=other`; they are not successful
probes. Token facts are omitted if unavailable and TokenFacts records the error.
Node independently validates whole lines, fixed function names, phase and runner
identity before reconstructing output. Each run accepts at most 60 capture lines
(including token and compiler facts), discards additional accepted lines and emits exactly one
`@@ci a2-evidence truncated=1` marker when that cap is exceeded. Invalid lines do
not consume this budget. EvidenceProcess reports bounded process
completion, not success of every probe. Raw captures remain private.


## Windows release update

The newest Windows sentence installs the authenticated new release in
`%LOCALAPPDATA%\CampaignBoard\releases\<newX>`. After `source`, before clone,
`board.ps1 update-check` runs the new release's update.py through Invoke-Wsl as
an owned account (Confirm-PhaseOwner, Resolve-WslHome). It is a foreground,
read-only Linux check: Python receives authenticated source on stdin and the
ASCII predecessor chain as inert base64 argv, without creating a stage or
changing a journal. A fresh home or matching HEAD returns skip/UPDATE_NONE.
A known older HEAD returns ok/UPDATE_AVAILABLE; an unknown or newer HEAD gives
need-user/UPDATE_UNKNOWN and asks for the newest sentence, then support.

`install/windows/predecessors.txt` is committed into X, one ASCII line per
older release: `<win-vN.N.N> <X sha1> <MANIFEST.sha256 sha256>`. The first entry
is win-v0.1.0, X 24430100cbccdaa3e6c7d95d66a04252bf5e89bc, manifest hash
90ae6ebdb0c036cc135a510b208a05e616e87e5b9083cd19c84b9034f6077d58.
The chain, update.py and update.sh are required archive files. Release-check
rejects malformed/duplicate entries and versions at or above its tag; it checks
published release data (CLI requires network verification unless --offline is explicit; network errors or unverified predecessors fail the check. The module API defaults to offline local verification; only offline mode may report PREDECESSORS_UNVERIFIED) and verifies newX's ignore rules for
node_modules/, .next/, .env.local and runs/ in an isolated checkout.

Consent uses exactly: יש לך כבר בורד מותקן. לעדכן אותו לגרסה החדשה? העסקים, הקמפיינים וההתחברות ל-Claude נשמרים.
After yes Claude tells the buyer to keep the board closed until completion,
then runs `board.ps1 start advance` / `board.ps1 wait advance`. Advance has a
1800-second total worker budget (including setup and terminal publication),
a hidden process with the usual scheduled-task fallback, and one optional
literal argument `--stop-board`. Every worker start and fallback admission
holds `phases/admission.lock` briefly while checking conflicting phase entry
reservations and pid/creation-time owners, then publishing ownership. Advance
refuses every other live worker, and every other worker refuses a live advance.
Owner checks share a fifteen-second deadline while holding admission; exhausted time returns UPDATE_BUSY.
A delayed worker rechecks admission when it claims its phase reservation.
worker-clean leaves the shared admission.lock inode in place.
A second advance also returns need-user/UPDATE_BUSY. Linux additionally holds
all eight step locks and maintenance/server/startup reservations throughout.

Advance reads plain detached .git/HEAD without running Git in the live tree.
The read-only query reports `@@board step=update-check status=ok code=UPDATE_SOURCE oldX=<sha>`. After an exchange, oldX is the journal's newX, checked against live HEAD and the recorded staging inode; otherwise it is plain HEAD. Windows reads the retained
`releases\<oldX>\MANIFEST.sha256` and authenticates its bytes against the new
chain before copying anything; absent or mismatched bytes give UPDATE_UNKNOWN.
The current release manifest covers an already-current retry. The new updater,
its message catalog, new MANIFEST, predecessor chain and authenticated old
MANIFEST are copied with Copy-WslUserBytes into an owned
`~/.campaign-board-upd-tmp-XXXXXXXX` folder, outside clone's sweep patterns.
The command is `bash --norc <stage>/update.sh advance <repo> <newX>
<new-manifest> <old-manifest> <predecessors> [--stop-board]`. No code is loaded
from the old checkout. Stage bytes are private and verified after transfer. After advance returns, Windows removes only that stage, pinned by device/inode, with an allowlist and hash/ownership checks of regular single-link files. It never recursively follows links. Uncertain cleanup retains the folder and lists its exact path in `@@warning code=UPDATE_STAGE_RETAINED path=<stage>`, preserved through start/wait.

Results use one @@board line: ok/skip exit 0, need-user exit 10, fail exit 20;
worker start/wait retain their existing running exit 30 protocol.
UPDATE_BOARD_OPEN asks the buyer to close the window and retry. After two
consecutive occurrences Claude offers exactly: לסגור את הבורד בשבילך?
Only a yes permits advance --stop-board, which checks active runs before
signalling the identity-verified board server (TERM, then KILL only after a
fresh identity check). UPDATE_RUN_ACTIVE and UPDATE_FOLDER_IN_USE require
finishing work or closing the named other application; stop-board cannot
bypass them. UPDATE_PORT_IN_USE: follow its line once (close programs or restart); if it repeats after a restart, stop for support.
UPDATE_STOP_FAILED asks for a reboot and the newest sentence.
UPDATE_BUSY asks to wait. UPDATE_LOCAL_CHANGES, UPDATE_GIT_CONFIG,
UPDATE_COLLISION, UPDATE_CONFLICT, UPDATE_JOURNAL and UPDATE_FAILED stop for
support; follow each Hebrew line, without manual renames/deletions or log reads.

The mode-600 journal `~/.campaign-board/update-journal.json` records oldX/newX,
staging/previous paths, identities and carry inventory before moving buyer
files. States are planned, moving:<i>, moved:<i>, swapping, swapped, done,
rolled-back, and superseded. Pre-swap recovery rolls back with NOREPLACE; swapping uses
recorded inodes to determine whether RENAME_EXCHANGE happened; after exchange
recovery only finishes forward. The live folder is never absent. Previous
folders remain; this update never deletes them. update-check never recovers
or removes journals. UPDATE_JOURNAL_PENDING for a different release than the pasted sentence requires Claude to ask the update consent question before advance; on no, stop. If the pending release cannot be established from the conversation, ask as well. Resuming the same already approved release routes back to advance;
UPDATE_ROLLED_BACK reruns the check, and a different requested X first resumes
the journal's transaction. After finishing X1 forward, advance authenticates X1 in X2's predecessor chain and the supplied X1 MANIFEST, archives the X1 journal as superseded without deleting any tree, and completes a fresh X1 to X2 transaction in the same call. Missing or untrusted X1 data returns UPDATE_UNKNOWN without retrying. The active journal, including rolled-back state, stays in place until the next planned journal atomically replaces it. Done cleanup belongs only to advance when returning UPDATE_NONE, under reservations after matching the doctor-passed journal newX to HEAD and the requested release. finish-done returns success without reservations for an already done journal matching plain HEAD.

UPDATE_ADVANCED resumes the normal guide at clone (CLONE_PRESENT), then node,
python, claude-install, Claude status/login, deps, browser, configure, doctor,
shortcut and first-start. The new launch.sh refuses startup until journal done.
Only successful Linux cb_doctor, as used by Windows, invokes the new checkout's
update.sh/update.py finish-done with its plain HEAD, and only if a journal
exists. The updater requires journal newX == HEAD for a swapped transaction. After a rollback, doctor may instead mark done only when journal oldX == requested X == plain HEAD and the live folder matches the recorded liveInode, and only after its staging folder has been archived. The done journal records that verified live X; every other rolled-back case remains gated. Marking failure prints a
Hebrew warning to contact support (`@@warning code=UPDATE_JOURNAL`, also printed by Windows, persisted as the validated worker updateWarning boolean); DOCTOR_OK remains successful and the startup
gate remains closed. It never marks done after doctor failure.

Business data and Claude login outside the checkout remain untouched; ignored
buyer files, including .env.local (moved first) and runs/, retain their identities.
Regenerable caches stay in the previous folder; later dependency steps may
rebuild node_modules, .next and the Python environment. Manually saved files
inside rebuilt dependency/cache folders are outside the preservation contract.

Compatibility boundary: published win-v0.1.0 cannot change. Its old sentence
after an update safely returns CLONE_FOLDER_EXISTS and needs support. Atomic
exchange prevents its clone from observing an absent target. Its launcher
before exchange may show its old maintenance/removal message; during a crash
after .env.local moves it fails closed. Use only the newest sentence and keep
the board closed through successful doctor. Uninstall remains deferred.
