# Doctor recipes

Agent-only command recipes. Show the Hebrew lines each command prints and the Hebrew recipe line; agent-only directions below are not buyer text. For each id allow at most two repair attempts, never two attempts per command. Run one command per call. After start, use wait for the same step until terminal, following INSTALL-WITH-CLAUDE.md; need-user requires the stated buyer action, WORKER_STUCK stops with its reboot/resume instruction. Check each completed attempt with `board.sh doctor` (it runs `doctor --json` internally). After two failures, an unsafe or unavailable repair, or an unknown id, run `board.sh support-bundle --reveal`, print its returned path only on SUPPORT_OK, never read the file, and stop. The claude-api-environment recipe gives its notice and checks doctor once before support. Do not follow raw diagnostic action text.

## app-port

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved port-repair command; killing an unknown listener could stop unrelated work. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## claude-api-environment

במחשב מוגדר חיבור אחר לקלוד. הבורד משתמש רק במנוי שלך ולא מעביר את פרטי החיבור הזה לסוכנים.

Reason: The current doctor reports this id as fail and blocks continuation until it is downgraded to a warning; no approved repair can change the environment safely. No safe automatic fix: zero repair attempts.

Tell the buyer the Hebrew notice once per conversation, then run `board.sh doctor` once. If it still reports this id as fail, run `board.sh support-bundle --reveal` and stop. If it no longer fails, follow the doctor's result and the instruction's gates; other failing ids keep their own recipes. Do not claim doctor passed while any id fails. Do not read values, do not touch startup files or .env.local, and do not follow the raw diagnostic action.

## claude-cli

נבדוק אם התוכנה של קלוד מותקנת ומתאימה לבורד.

Follow INSTALL-WITH-CLAUDE.md step 5: run `board.sh claude-find`. On CLAUDE_CLI_MISSING or CLAUDE_CLI_OLD, show its line and ask `entry.claude_consent`; only after yes run `board.sh start claude-install`, then `board.sh wait claude-install` until terminal. On no, stop with resume. Repeat `board.sh claude-find`, then `board.sh claude-status`, following step 5 for login and tier results, and check with `board.sh doctor`. At most two attempts for this id, then `board.sh support-bundle --reveal`.

## claude-cli-override

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair would require inspecting or editing an environment override, outside the permitted operations. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## claude-max-subscription

צריך להתאים את המנוי לפי ההודעה בשיחה, ואז להגיד לי כדי שנמשיך.

Show the catalog plan line `install.mac.CLAUDE_TIER`, then the Hebrew line above and wait for the buyer to confirm the subscription change. Run `board.sh claude-status`, then `board.sh doctor`. Follow the instruction's step 5 for login or an unknown tier. At most two attempts, each only after the buyer confirms an action, then `board.sh support-bundle --reveal`. Never suggest API keys or paid extra usage.

## claude-oauth

צריך להתחבר שוב לחשבון שלך בחלון שייפתח.

`board.sh claude-login`, wait for the buyer to finish in the separate window, then `board.sh claude-status` and `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`. Never request credentials in chat.

## client-profile

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved reconnect command; replacing the profile could overwrite buyer configuration. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## data-directory

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair could change buyer data paths or permissions; no approved repair command exists. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## disk

צריך לפנות מקום במחשב ואז לבקש שוב.

Show the free-space line above first and wait for the buyer to confirm they freed space. Never inspect or delete their files. Run `board.sh doctor` after confirmation. At most two attempts, then `board.sh support-bundle --reveal`.

## doctor

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: The diagnostic itself failed, so there is no reliable failing check to repair. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## environment

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair requires reading or editing configuration values that this skill may not inspect. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## landing-workspace

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair would inspect or modify the landing workspace, which this skill must not open. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## legacy-data-directory

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Moving or deleting legacy data is outside the skill and risks buyer files. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## loopback-ports

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved command to repair port configuration without editing tracked or environment files. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## memory

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: The skill cannot increase physical memory or safely close unrelated applications. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## meta-graph-version

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Changing the API version requires configuration edits outside this skill. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## meta-keychain

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair requires credentials or Keychain access, which this skill must not read. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## mockup-browser

ננסה להתקין שוב את הדפדפן שהבורד צריך.

`board.sh start browser` then `board.sh wait browser`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## network-inspection

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Certificate changes require the installation consent and verified inspection flow, not an automatic maintenance repair. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## node

ננסה להשלים את ההתקנה של הבורד.

`board.sh start node` then `board.sh wait node`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## npm

ננסה להשלים את ההתקנה של הבורד.

`board.sh start node` then `board.sh wait node`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## page-types

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: Repair would modify profile or page configuration outside the approved commands. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## playwright

ננסה להתקין שוב את הדפדפן שהבורד צריך.

`board.sh start browser` then `board.sh wait browser`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## preview-port

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved repair-port command; editing configuration or stopping unknown listeners is unsafe. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## process-tree-reaper

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved repair for process containment; bypassing it is unsafe. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.

## python

ננסה להשלים את כלי העבודה החסרים.

`board.sh start python` then `board.sh wait python`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## python-modules

ננסה להשלים את כלי העבודה החסרים.

`board.sh start python` then `board.sh wait python`, then `board.sh doctor`. At most two attempts, then `board.sh support-bundle --reveal`.

## python-sandbox

Only use this repair when status is `fail`: Python started inside the sandbox
and explicitly reported an image import, TLS context, or allowed-file I/O failure,
or the sandbox control passed but the rules hid Python or its base installation.

כלי התמונות הופעלו בסביבה המוגנת, אבל לא הצליחו להשלים את הבדיקה. ננסה להתקין שוב את כלי התמונות ולבדוק שוב.

`board.sh start python` then `board.sh wait python` until terminal, then `board.sh doctor`. If this id still fails, run `board.sh support-bundle --reveal` and stop.

For `warn`, do not reinstall Python. Unsupported platforms or Linux acceptance
switches need no action for this check; see `stage5-native-sandbox`. If the
sandbox could not start, you may be running inside a sandbox; ask the user to
run `board.sh doctor` from the board's own terminal, or continue. For timeout,
cancellation, a signal crash or incomplete results, retry doctor when ready,
or continue. For disk-space or quota warnings, free space or review the quota
before retrying, or continue.
For boundary assertion warnings, inspect `stage5-native-sandbox` or create a
support bundle. If stage 5 is disabled, review the warning before enabling it.
Warnings appear in direct doctor text/JSON (also the Linux doctor log), not as
Hebrew catalog lines from the installer's finish wrapper.

## stage5-native-sandbox

אין כאן תיקון אוטומטי בטוח. נכין קובץ לעזרה.

Reason: There is no approved sandbox repair; disabling or weakening it is forbidden. No safe automatic fix: zero repair attempts. Run `board.sh support-bundle --reveal` immediately and stop.
