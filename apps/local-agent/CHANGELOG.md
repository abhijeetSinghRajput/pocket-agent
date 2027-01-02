# Pocket Agent PC agent: release notes

## 3.18.5 (Windows)

Fixes for chats you started on the PC and continue from the phone. Upgrading: `pocket-agent update`.

- A chat no longer stays on "working" after Claude has finished. When a background task (a build, a
  deploy check) ended and Claude followed up on its own, the app kept showing "working" for good.
- A message sent from the phone just as the chat was going idle is no longer lost: it runs.
- A message sent to a chat whose last turn failed now runs at once instead of waiting.

## 3.18.4 (Windows)

Pocket Agent now keeps itself running and recoverable on Windows, and chats survive restarts and
updates. Upgrading from 3.15.x or later: `pocket-agent update`.

### Staying up
- **Supervision**: a per-user scheduled task keeps the agent running and restarts it after a crash.
- **Safe updates**: `pocket-agent update` keeps the previous version aside, checks the new one comes
  online, and puts the previous one back if it doesn't.
- **Automatic recovery (the Guardian)**: recovers Pocket Agent when the agent itself can't run,
  reports the PC's health to your account, and lets you check, start, stop or restart it from the
  app. `pocket-agent connect` offers it as the recommended choice (Enter turns it on; answer No to
  skip); `--yes` accepts it, `--no-guardian` skips it. Turn it on or off any time:
  `pocket-agent guardian on` / `off`. Connect never turns an existing Guardian off, and updating
  keeps whatever the PC had. It uses the Node implementation; an opt-in native Guardian is in beta
  (`pocket-agent guardian on --impl go --binary <guardian.exe>`; `pocket-agent guardian on` goes back).

### Chats
- Chats started from the app run in their own session hosts and keep running across agent
  restarts, crashes and updates. Stop in the app can keep them running.
- Editor sessions that use Pocket Agent's hooks stay messageable from the phone after the agent
  restarts, without typing on the PC first.
- A turn interrupted by a restart is reported as interrupted and never run twice.

### Approvals
- An approval decision is applied once, however many copies reach the PC; a decision that arrives
  after the request ended on the PC is never applied. The phone and the PC agree on the outcome.
- An approval nobody answers in time is reported as "no answer", not as a denial. Not run either way.

### Uninstall
- `pocket-agent uninstall` asks whether to also remove the PC from your account (default No);
  `--revoke` does it without asking. `--yes` alone never removes it: the PC then stays listed in the
  app until you remove it there. If the server can't be reached, everything on the PC is still
  removed and it says so.

### Fixes
- `pocket-agent guardian off` / `on` explain a scheduled task they can't change (one set up from an
  elevated session) and how to fix it, instead of reporting success or a bare "Access is denied".
- Many reliability fixes in supervision, locks and recovery.

### Requirements
- Windows 10/11, Node.js 24.7 or later. macOS and Linux: the agent runs as before, without
  supervision or the Guardian (coming in a later release).
