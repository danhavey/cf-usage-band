# CF Ninjas usage band for Claude Code

A band above the Claude Code prompt box:

```
● cache warm 42m | Pro · 5h 61% · week 32% | monthly usage/limit $12.40 / $50.00 | usage credits $8.15
```

- **Prompt cache**: warm with minutes left, or cold, and a warning five minutes
  before it goes cold. On a chat over 150k tokens it also says how much the
  next message will re-read.
- **Plan limits**: 5-hour and weekly usage ("no 5h limit" on Ultra).
- **Hard stop at 98%**: at 98% of the 5-hour or weekly limit the band refuses
  every tool call, so Claude stops the work, tells you and asks what to do. Type
  `resume past 98` (or `/usage-band resume`) to carry on until the limit resets.
  It applies in Claude Code sessions (local, cloud and project threads), not in
  claude.ai chat.
- **With the Claude Usage Monitor on the same computer**: the plan name,
  monthly usage against its limit, and the usage-credit balance.

It works in cloud sessions and local ones. On a computer without the widget,
the band asks Anthropic itself for the plan, monthly usage and credit balance.

**Cloud sessions** can't read your computer, and Anthropic doesn't give a cloud
session those figures. So the widget sends the band's figures to the CF Ninjas
relay every few minutes, and the band reads them back with a link code. Ticking
**Show usage band in Claude Code** sets that code up for you: the widget adds
`CF_USAGE_LINK` to each of your cloud environments on claude.ai, and where an
environment's network access is limited, adds the relay to its allowed hosts.
It checks again each time it starts, so new environments get linked too.
**Link Cloud Sessions…** in its menu does it on demand. If that can't be done
automatically, the widget shows the steps to do it by hand. For a single
session, type `/usage-band link <code>`.

Type `/usage-band` to see where each figure came from.

**Let Claude watch the limits**: the band includes a `usage-limits` skill. Tell
Claude something like "check the usage monitor and keep working until 95%, then
stop". It reads the 5-hour and weekly figures from the widget (on your computer
from its `store.json`, in a cloud session through the relay with your link
code), checks before each batch of work, and stops on its own when either limit
reaches the share you named. Needs Claude Usage Monitor 1.8.16 or later.

## Install

The easiest way: in the Claude Usage Monitor's menu, tick
**Show usage band in Claude Code**. It adds the band to your claude.ai account,
and it appears in every new Claude Code session on that account.

By hand: at claude.ai/customize/plugins choose **Add → Add marketplace**, enter
`danhavey/cf-usage-band`, install **cf-usage-band**, then start a new session.

Its network requests go to Anthropic (api.anthropic.com), signed in as the
session already is: Claude Code adds the sign-in itself, and the band never
sees it; and, once linked, to the CF Ninjas relay
(cfninjas-usage-app-download.dan4277.workers.dev) with the link code only. The
relay keeps a plan name, a few dollar amounts and a time, filed under a hash of
the code, and deletes them after 30 days unused. If your cloud environment's
network access is limited, allow that host. With the widget on the same
computer and up to date, the band reads the widget's saved figures instead.

This repository is published from the widget's source; changes made here are
overwritten.
