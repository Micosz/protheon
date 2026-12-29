# Contributing

## Read first

1. [Spec (#1, Thai)](https://github.com/Micosz/samut/issues/1): what v1 does and what is out of scope
2. [docs/design.md](docs/design.md): how to build it
3. [SECURITY.md](SECURITY.md): rules a change must not break
4. Your issue: scope and acceptance criteria

Coding agents: [AGENTS.md](AGENTS.md) has the short rules. Antigravity loads it by itself.

## Setup

You need macOS, Node.js 26 or later, and Git. `npm test` uses fake agents, so most issues need no Claude or ChatGPT account. Changes to an agent's adapter need that agent signed in: a paid Claude plan, a ChatGPT account (a free one works), or a Google account. Run `npm ci --ignore-scripts` once, then `npm run dev:fake` to use the app with a fake agent.

Real-agent checks need `claude`, `codex` or `agy` installed and signed in with **your own** account. Never share a sign-in or token.

## Work on an issue

1. Take an issue whose blockers are closed, and assign it to yourself.
2. Branch from `main`: `<issue-number>-<short-name>`.
3. Keep the pull request to that issue. Write `Closes #<number>` in it.
4. If the design is wrong or unclear, comment on the issue first. Update `docs/design.md` in the same pull request when a decision changes.

## Done means

- Every acceptance criterion is met, with a test through HTTP where one is possible.
- `npm test` and `npm run typecheck` pass.
- No new runtime dependency.
- No real chat, account detail, token or personal path is in code, fixtures, logs or screenshots.
- A change to an adapter or sandbox includes `npm run test:sandbox` output from someone signed in to that agent, with personal paths removed.
- Another person has reviewed it.
