# NotiHush

**Quiet your GitHub notifications with simple rules. Mentions and review requests stay.**

GitHub tells you about every bot update, draft, beta release and busy repo. The one review request that needs you is somewhere in the middle. NotiHush clears out the rest, and shows you why it muted each thing.

![Sample inbox with five rules switched on: six of eleven notifications are muted, and mentions and review requests are marked "Always kept"](docs/demo.jpg)

## Quick start

Nothing to install.

1. **Sign in** with GitHub at [notihush.ekoverse.in](https://notihush.ekoverse.in). It asks for one permission: your notifications.
2. **Switch on the rules you want**, such as "Mute bots". You see what they would mute, and nothing changes yet.
3. **Press "Turn on NotiHush".** It keeps working in the background, and you can undo what it does.

Not sure yet? [Try the demo without signing in](https://notihush.ekoverse.in/#demo).

![Dashboard showing how many notifications were muted, with a switch for each rule](docs/dashboard.jpg)

Free covers three rules, checks every 30 minutes and keeps 7 days of history. Pro and Team plans aren't open yet.

## Run it yourself

Prefer to keep everything in your own hands? The same rules run from your terminal or as a GitHub Action, with no limit on rules. You can also [host the web app yourself](docs/hosting.md).

### From your terminal

You need [Node.js](https://nodejs.org) 22.18 or newer. If you use the [GitHub CLI](https://cli.github.com), you are already signed in.

```sh
npx github:EkoVerse/notihush init          # creates notihush.yml
npx github:EkoVerse/notihush run           # preview
npx github:EkoVerse/notihush run --apply   # do it
npx github:EkoVerse/notihush history       # what was muted
npx github:EkoVerse/notihush undo 1        # undo one item
```

### As a scheduled GitHub Action

Use a **private** repository, so your rules stay private.

**1. Add your rules** in a file named `notihush.yml`:

```yaml
apply: false   # false = only show what would happen

rules:
  - mute all bots
  - mute draft pull requests
  - mute pre-releases
```

**2. Add a login.** [Create a classic token](https://github.com/settings/tokens/new?scopes=notifications&description=NotiHush) with only `notifications` ticked. In your repository, open Settings > Secrets and variables > Actions, and save the token as `NOTIHUSH_TOKEN`.

**3. Add the schedule** in `.github/workflows/notihush.yml`:

```yaml
name: NotiHush
on:
  schedule:
    - cron: '17 * * * *'   # once an hour
  workflow_dispatch:
permissions:
  contents: read
jobs:
  quiet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: EkoVerse/notihush@v1
        with:
          token: ${{ secrets.NOTIHUSH_TOKEN }}
          details: true   # list titles in the run summary; private repositories only
```

Open the Actions tab, choose NotiHush and press "Run workflow". The summary shows what would be muted. When you are happy, change `apply` to `true`.

## Rules

In the web app, most rules are switches. You can also write a rule as a sentence, everywhere:

| You want to | Write |
|---|---|
| Mute bots, all or some | `mute all bots` or `mute dependabot and renovate` |
| Mute drafts | `mute draft pull requests` |
| Mute pre-releases, keep full releases | `mute pre-releases` |
| Mute what is closed or merged | `mute closed and merged` |
| Mute team mentions, keep mentions of you | `mute team mentions` |
| Mute review requests to a team, keep the ones to you | `mute team review requests` |
| Mute a repo or a whole organization | `mute everything from acme/website` or `mute everything from acme/*` |
| Mute old threads | `mute anything older than 30 days` |
| See only reviews and direct mentions | `focus mode` |
| Always keep something | `keep everything from acme/billing` |

Limit a rule with `in acme/website`. Choose the action by writing `mark as read` (the default), `mark as done` or `unsubscribe from`. If a sentence isn't clear, NotiHush tells you instead of guessing.

<details>
<summary>Exact settings instead of sentences</summary>

```yaml
rules:
  - kind: bots            # bots, drafts, prereleases, closed, team_mentions, team_reviews, repos, older_than, focus
    action: done          # read, done, unsubscribe, keep
    bots: [dependabot]    # optional
    repos: [acme/*]       # optional, needed for "repos"
  - kind: older_than
    days: 30
  - kind: repos
    repos: [acme/noisy]
    include: [assign]     # also mute assignments here; only if you are sure

include_read: false       # also look at notifications you already read
keep_threads: [123456]    # thread numbers to leave alone
```

</details>

## How it avoids hiding something important

- **Direct mentions, review requests, assignments, security alerts, approvals and invitations are kept.** A rule can only touch them if you name them with `include`. There are three exceptions, because that is what these rules are for: focus mode also quiets assignments, "closed and merged" also quiets finished review requests and assignments, and "team review requests" quiets requests that went to a team and never to you by name.
- **It looks twice.** GitHub can label a notification "subscribed" when you were really mentioned or asked to review. NotiHush checks GitHub's own record of why you are involved, and the pull request or issue itself, before muting it.
- **"Keep" always wins.** When two muting rules disagree, the gentler one wins: read, then done, then unsubscribe.
- **When it can't check something, the notification stays in your inbox.**
- **It starts in preview.** Nothing changes until you say so.

## What undo can do

GitHub doesn't let any app move a notification back from Done or mark it unread. This is what you get instead:

| Action | Web app | Terminal |
|---|---|---|
| Mark as read | It's still in your inbox. The rule stops touching it | Same |
| Mark as done | Waits one hour first (you can change this), with full undo. After that, a link to your Done list | A link to your Done list. The rule stops touching it |
| Unsubscribe | Subscribes you again | Same |

The Action has no undo button. Add the thread number from the run summary to `keep_threads` instead.

## How it compares

| | Good at | What NotiHush does differently |
|---|---|---|
| GitHub's own inbox filters | Finding and grouping notifications by hand | Acts on them for you, on a schedule |
| [Octobox](https://octobox.io) | Sorting through notifications by hand in a full inbox app | You set rules once and keep using GitHub's own inbox |
| [gh-not](https://github.com/nobe4/gh-not) and similar tools | Powerful rules in the terminal | Plain sentences, preview first, protected mentions and reviews, and a hosted version with undo |

## Questions

**Is my login safe?** With a `notifications` token, NotiHush can read your notification list, mark items read or done, and change thread subscriptions. It can't read or change your code. The web app stores your login encrypted and never writes it to logs.

**Does it work with private repositories?** Partly. With only the `notifications` permission, it can't see whether a private pull request is a draft, closed or merged, who commented, or whether a review was asked of you or your team. Bot, draft, pre-release, closed and team review rules leave those alone. Other rules work, but keep a private item when you are involved in it, for example because you commented. For the Action and terminal, a token that also has `repo` removes this limit, but it can read and change your code, so think first.

**Why can't I use a fine-grained token?** GitHub's notifications API only accepts classic tokens and OAuth logins.

**Will I miss a draft that becomes ready?** GitHub sends no notification for that unless you are asked to review. The web app and terminal version remind you. The Action can't, because it remembers nothing between runs.

**My organization's notifications are missing.** The organization may need to approve the app or token first. Ask an owner.

**Does it cost Actions minutes?** In a private repository, yes: about one minute per run, so about 720 a month when it runs hourly.

**It stopped running.** GitHub switches off schedules in public repositories after 60 days without activity. Open the Actions tab and enable it again.

## Contributing

Bug reports and ideas are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). For security problems, see [SECURITY.md](SECURITY.md).

## Licence

[AGPL-3.0](LICENSE). NotiHush is an independent project and is not affiliated with GitHub.

Made by Aman Choudhary / [Ekoverse](https://ekoverse.in)
