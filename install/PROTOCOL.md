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
or 20 for failure. Only `start` and `wait` MAY return 30 for work still running;
the caller MUST call `wait` again. Library validation or I/O errors return 2;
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
writes `phases/<step>.owner` with these informational lines:

```text
attempt=<id>
pid=<positive integer>
started=<process start time string>
```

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
`CAMPAIGN_BOARD_PROC_ROOT` supplies a fake Linux proc tree only when
`CAMPAIGN_BOARD_TEST=1`; production MUST ignore it.

Windows uses the same lock and mutex filenames with
`[IO.File]::Open(..., FileShare.None)` held by the worker. State writers
(start's current publication, wait's lost marking, and commit's WORKER_START)
also open the step lock file exclusively without waiting and hold it through
their write. The worker retries acquisition for about two seconds. Lane W
implements the equivalent worker and child-lifetime protection.

## Start, recovery, and wait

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
stale takeover, or handoff. If the worker is killed while a child still holds
fd 9, the step remains running and another start MUST NOT run. Once all
holders die the kernel releases the lock automatically. The later Mac
launcher keeps `AbandonProcessGroup=false` so launchd reaps the same process
group; shared liveness does not require a PID-based recovery decision.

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
Immediately before printing its final running line, wait MUST re-read `.current`
only if at least one second remains before the absolute deadline, allowing for
clock granularity and the two-second operation reserve. Otherwise it MUST omit
`attempt`. If refreshed, use that valid attempt, or omit it if current cannot
be read.

Each valid `wait` MUST print exactly one progress line:

- Terminal status: the stored `last`, returning 0, 10, or 20 by status.
- Live current attempt or expired deadline: `status=running code=WORKER_RUNNING`
  with the observed current attempt when available, returning 30.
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
the worker MUST stop the child tree, reap its direct child, and store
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

Tree cleanup stops ancestors while discovering descendants, then sends TERM
and resumes them so parents can reap; KILL is the bounded fallback. It MUST
NOT signal the worker's shared process group. Native process-list permission
is needed for this cleanup; the kernel lock still protects against replacement
while any surviving child retains its descriptor.

`CAMPAIGN_BOARD_TEST=1` gates fault/delay/barrier hooks used by the regression
suite. They do not affect production. Persistent files are only the documented
current, JSON, lock, mutex, owner, and per-attempt log files; successful operations
remove temporary status, owner, current, and capture files.
