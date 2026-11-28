---
name: linkedin-cli-usage
description: How to drive the `linkedin` CLI (local service + Chrome extension) to read and act on LinkedIn - notifications, comments, liked posts, people and job search, messages, invitations, scheduled posts - as a user of the finished tool, not a developer of it. Use whenever asked to check LinkedIn, reply to comments, comment on liked posts, search people/jobs/hiring posts, read or send messages, manage invitations, publish or schedule a post, or to diagnose why the linkedin CLI or its extension does not work.
---

# linkedin CLI usage

The CLI's own `--help` is the source of truth; this skill mirrors it. If a flag
differs from what is written here, run `linkedin <group> <command> --help` and
trust that. Machine-readable help: `linkedin <group> <command> --help --json`.

```bash
linkedin help                     # groups
linkedin help post list           # one command: description, flags, limits, examples
```

Groups: `service config extension doctor update post people message comment job
notification invitation browser tabs queue`.

## Before anything else: is it healthy?

```bash
linkedin service status    # running? extension connected? versions match? halted? budget?
linkedin doctor            # 9 checks; every failure has a `fix` line; exit code 1 on failure
```

- `service not running` -> `linkedin service start`.
- `Extension: NOT connected` -> the user must load the extension in Chrome
  (`linkedin extension install` prints the steps); never try to fix Chrome yourself.
- `halted` (login wall, captcha, checkpoint) -> stop all LinkedIn work, tell the
  user to resolve it in the browser, then `linkedin service resume` only after they confirm.
- Version mismatch between service and extension blocks every call: run `linkedin update`
  or reinstall the extension; do not work around it.

## Output format (important for agents)

Your shell is not a terminal, so you get **JSON on stdout** and, on failure, a JSON
object on stderr with a non-zero exit code. Parse the JSON; do not scrape text.
Force a format with `--json` / `--text` or `LINKEDIN_CLI_FORMAT=json|text`.
Exception: commands that have their own `--text` flag (`post publish|schedule`,
`message send`, `comment add|reply`, `browser type`) use it for the content, so
only the environment variable switches their output format.
Exit codes are documented in the project README (2 = usage error, 6 = rate limit,
8 = port in use); a failed command always explains itself, quote the message.

## The rule for anything that leaves the machine

Outward actions: `post publish`, `post schedule`, `post delete-scheduled`,
`people connect`, `message send`, `comment add|reply|like`,
`invitation respond|withdraw`, `browser click|type`, `queue enqueue` of those.

1. Run the command **without** `--confirm`. It returns a `preview` with the exact
   arguments and the current budget; nothing is sent.
2. Show the user the exact text, target and recipient. Wait for an explicit yes
   **for that item**. An earlier approval of a different item does not count.
3. Only then re-run the same command with `--confirm`.
4. Never add `--confirm` on your own initiative, never batch-confirm a list the
   user has not seen, never invent text the user did not approve.

Limits are enforced by the service, not by you: 15 actions per hour, 60 per day,
20-30 s between actions, 20 invitations per 24 h. Over the limit -> `RATE_LIMIT`
(exit 6) with a `retryAt`; wait, do not loop. Queued jobs wait on their own.

If a result is `unverified` (the service died or the outcome is unknown) **do not
repeat the action**. Check the real state first (`comment list POST`,
`message read ...`, `post list`), tell the user, and let them decide.

## Typical workflows

**Daily review (read-only)**
```bash
linkedin notification list --actionable-only
linkedin comment unanswered --posts 5
linkedin message list --unread-only
linkedin invitation list --direction received
```

**Reply to comments under my posts**
```bash
linkedin post list --limit 5                 # my recent posts -> url
linkedin comment list POST_URL               # threads; needsReply / replyTo = comment id
linkedin comment reply POST_URL --comment-id ID --text "..."          # preview
linkedin comment reply POST_URL --comment-id ID --text "..." --confirm   # after approval
```

**Order inside one comment thread: `comment like` BEFORE `comment reply`.**
After a reply is sent LinkedIn re-renders the thread's React DOM (scroll shifts,
ids and containers change), so a later `comment like` fails with
`EXTENSION_ERROR: Like button not found`. Like first, then reply.

**Comment on posts I liked but have not commented on**
```bash
linkedin post list --feed reactions --limit 10     # url may be null for some items
linkedin comment list POST_URL                     # `me` is my profile slug: skip posts where
                                                   # any thread/reply has a `profile` containing it
```
Posts with `url: null` cannot be checked; say so instead of guessing. Write the
comment in the language of the post, as plain text, **no emojis**, no hashtags,
specific to the post (no generic praise). Draft for the user, then preview/confirm.

**Find people / hiring posts / jobs**
```bash
linkedin people search --keywords "frontend lead" --network 2 --network 3
linkedin people profile PROFILE_URL         # opening a profile is visible to its owner
linkedin post search --keywords "hiring react" --date-posted past-week
linkedin job search --keywords "Tech Lead React" --remote --posted-within week
linkedin job get JOB_ID_OR_URL              # never applies; `job save` only saves privately
linkedin job apply JOB_ID_OR_URL --resume "cv" --phone "+380..." --no-follow --answer "years=8" [--confirm]
linkedin job apply JOB_ID_OR_URL --state    # read the already open Easy Apply dialog, change nothing
```
`job apply` only PREPARES an Easy Apply form: it fills what the flags give, walks Next/Review and stops before "Submit application" (it never clicks Submit and has no flag for it). Read `emptyRequired`, `resume` (name and date), `follow` and `readyToSubmit` from its output, tell the user what is missing, and let the user click Submit in Chrome. Preview without `--confirm` first.
`people connect` and `message send` are outward: preview, show the person and text, confirm.

**Posts**
```bash
linkedin post publish --text "..." [--media /abs/path.jpg]       # preview first
linkedin post schedule --text "..." --at 2026-11-05T09:30:00+02:00
linkedin post scheduled                                          # LinkedIn's own scheduled list
```
`post delete-scheduled --when "<exact when string from post scheduled>"` is irreversible.

**Background queue** (long or delayed work; same preview/confirm rules)
```bash
# TOOL is the internal handler name (post, schedule, connect, sendMessage, commentPost, replyComment, ...);
# --args takes the same fields as the direct command, camelCase
linkedin queue enqueue commentPost --args '{"post":"URL","text":"..."}' --not-before ISO --key IDEMPOTENCY_KEY
linkedin queue list --status queued            # queued|running|done|failed|unverified|cancelled
linkedin queue list --status unverified        # may have happened: check LinkedIn first
linkedin queue get ID
linkedin queue cancel ID                       # only waiting jobs
```

**Pin a tab / low-level control** (only when LinkedIn changed its UI)
`tabs list`, `tabs use TABID`, `tabs clear`, `browser snapshot`, `browser read`,
`browser click --label ...`, `browser type --text ...`. Click and type are outward and
need `--confirm`; prefer the dedicated commands.

## Failure report (mandatory)

If any command in a run fails, the final report must end with a section
"What went wrong (error diagnostics)". For every failed item give:

1. the exact error code/message, quoted (`EXTENSION_ERROR: Like button not found`);
2. the technical cause, stated as one of: DOM mutation after an earlier action,
   post deleted/removed, comment box absent (commenting restricted, e.g. 1st-degree
   only), selector/UI-language mismatch, rate limit/HALT;
3. the fix or next step (reorder actions, skip the post, retry later, ask the user).

Known cases:
- `Like button not found` after a reply: DOM rebuilt; like before reply.
- `Post not found` / "This post was deleted or removed": the post vanished between
  reading the feed and acting. Skip it; do not retry.
- `Element not found: {"postEditor": true}`: page loaded but no comment box. The
  author restricted comments or the post is being removed. Skip it; say which.

Do not summarise failures as "some actions failed"; list each one.

**Research other authors (read-only)**
```bash
linkedin post list --profile https://www.linkedin.com/in/some-slug/ --limit 20
```
Compare `reactions`/`comments` and first lines of `text`. Reposts are included, so filter by
`author`. The visit may be visible to that person; keep to a few profiles per session.

## Facts worth knowing

- Reads are slow (the extension drives a real Chrome tab); one call can take
  tens of seconds. Do not run reads in parallel; the service serialises them anyway.
- Feed and comment texts end at LinkedIn's "... more" cut; long ones are truncated.
- Selectors use English UI labels; if LinkedIn is not in English, actions may fail.
- Job search ignores LinkedIn's location/remote URL filters; they are appended to the
  query text and matched loosely. `job tracker` reads only the first page.
- Opening a profile shows up in "Who viewed your profile".
- Everything outward was only tested against a fake extension plus partial live
  checks of read commands. Treat the first real use of each outward command as
  untested: preview carefully and verify the result on LinkedIn.
- Automating LinkedIn is against its User Agreement; keep the volume human and
  never try to bypass the limits, the pauses or a HALT.
- Port conflict (`PORT_IN_USE`): `linkedin config set port N`, restart the service
  and enter the same port in the extension popup. `linkedin update --check` compares
  versions; `linkedin update` replaces the binary and extension unless a job is running.
