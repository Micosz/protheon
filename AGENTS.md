# Protheon: rules for coding agents

Protheon is a local macOS app for one user. It runs the `claude`, `codex` and `agy` CLIs in sandboxes and keeps one shared chat history.

## Before you write code
1. Read the GitHub issue you were given, with its comments. It is the scope.
2. Read `CONTRIBUTING.md`, all of `SECURITY.md`, and the sections of `docs/design.md` that the issue names.
3. Write a short plan that maps each acceptance criterion to a change and a test. Wait for a person to accept it.

## Never
- Weaken a sandbox rule, a permission list, a CSP or a path check. If a rule cannot be met, stop and ask.
- Add a runtime dependency or a build step.
- Create `.agents`, `.agent`, `_agents` or `_agent` in this repository. Protheon refuses to run Gemini in a folder that has one.
- Use `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write`.
- Edit a migration that is already in `main`. Add a new one at the end of `migrations`.
- Read or change `~/Library/Application Support/Samut/`. It holds the user's real chats.
- Run `npm run test:sandbox`, `npm run install-app`, or any real agent CLI. A person does that.
- Skip, delete or loosen a test to make it pass.

## Code
- Server: TypeScript that Node 26 runs directly, so erasable syntax only (no `enum`, `namespace` or parameter properties). Page: plain JavaScript in `public/`.
- A new file in `public/` must be added to `files` in `src/server.ts`.
- Text in the page is English, short and plain.
- Comments say only why, in one line.
- Make the smallest change that meets the issue. Do not reformat or rename other code.

## Check your work
- `npm run typecheck` and `npm test` (macOS; no account, network or quota).
- `npm run dev:fake` opens the page with fake agents. Put `[slow]`, `[edit]`, `[fail]` or `[stubborn]` in a message to act out a case.
- Test through HTTP with the helpers in `test/helper.ts`. A test should fail without your change.
- Update `docs/design.md` in the same pull request when behaviour, the API or the database changes.
