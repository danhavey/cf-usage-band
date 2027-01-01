---
name: usage-limits
description: Read the person's Claude 5-hour and weekly usage from the Claude Usage Monitor and stop work at a share they chose. Use when they say to check the usage monitor, work until a percentage, stop at N%, or ask how much usage is left.
---

# Check usage and stop at a chosen share

The Claude Usage Monitor (CF Ninjas) on the person's computer reads their
5-hour and weekly usage from claude.ai. This skill reads the same figures so
you can keep working until a share they name, then stop on your own.

## 1. Read the figures

Try these in order and use the first that answers.

**On the person's computer** (a local Claude Code session): read the widget's
`store.json`, key `claudeUsageStats`.

- Mac: `~/Library/Application Support/CF Ninjas AI Usage Widget/store.json`
- Windows: `%APPDATA%\CF Ninjas AI Usage Widget\store.json`

Fields: `fiveHour.percent`, `fiveHour.resetsAt`, `weekly.percent`,
`weekly.resetsAt`, `fetchedAt` (milliseconds). `fiveHour.none: true` means the
plan has no 5-hour limit. `ok: false` means the last read failed.

**In a cloud session**: the widget sends its figures to the CF Ninjas relay,
and the environment holds the link code as `CF_USAGE_LINK`.

```sh
curl -s -H "Authorization: Bearer $CF_USAGE_LINK" \
  https://cfninjas-usage-app-download.dan4277.workers.dev/relay/v1
```

Fields: `fiveHourPercent`, `fiveHourResetsAt`, `weeklyPercent`,
`weeklyResetsAt`, `noFiveHour`, `fetchedAt` (milliseconds). Never put the code
in a URL, a file, a commit or a message.

- `CF_USAGE_LINK` empty, or the host refused: the environment isn't linked.
  Tell the person to choose **Link Cloud Sessions…** in the widget's menu (and,
  if the environment limits network access, to allow
  `cfninjas-usage-app-download.dan4277.workers.dev`), then start a new session.
- HTTP 404: the widget hasn't sent figures yet. It sends only while
  **Show usage band in Claude Code** is ticked in its menu.
- No percentages in the answer: the widget on the computer is older than
  1.8.16. Ask the person to update it (menu, Check for Updates).

## 2. Trust only fresh figures

If `fetchedAt` is more than 30 minutes old, the computer with the widget is
probably asleep or offline. Say so and ask the person for the two numbers
instead of guessing.

## 3. Work to the chosen share

- Use the share the person named (for example "stop at 95%"). It applies to
  both limits unless they say otherwise. With no share named, ask once.
- Check before each batch or chunk of work, and after any long step. Check
  more often as you get within 10 points of the stop.
- When either limit is at or past the share, finish or safely pause the
  current step, then stop starting new work. Tell the person which limit hit
  what share and when it resets, in their time zone, and what is left to do.
- A limit that resets before the next batch starts counts as its new figure.
