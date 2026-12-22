# Contributing

Thanks for helping. For a larger change, please open an issue first so we can agree on it.

## Set up

You need Node.js 22.18 or newer.

```sh
npm ci
npm test
npm run typecheck
npm run build     # updates dist/, which must be committed
```

## Where things are

| Folder | What it holds |
|---|---|
| `src/core` | The rule engine, GitHub client and rule parser. Shared by everything |
| `src/cli.ts`, `src/action.ts` | The terminal version and the GitHub Action |
| `web/src`, `web/client`, `web/public` | The web app: server, browser code and pages |
| `test` | Tests, with an in-memory copy of GitHub's API in `fake-github.ts` |

To run the web app on your computer, see [docs/hosting.md](docs/hosting.md).

## Rules for changes

1. Never mute a mention, review request or assignment unless the user clearly asked for it. If something can't be checked, keep it.
2. Add a test for every rule or action you change.
3. Never log tokens or notification titles.
4. Keep messages short, friendly and free of jargon.

By contributing, you agree that your work is released under the AGPL-3.0 licence.
