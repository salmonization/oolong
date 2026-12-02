# oolong

Proxy node manager: a Go agent on each VPS (`agent/`) and a Cloudflare
Worker dashboard (`dash/`). `CLAUDE.md` is a symlink to this file.

- `docs/DESIGN.md`: the design. Only the design session edits it.
- `docs/WORKFLOW.md`: who owns which path and branch, what a task and
  a report hold, how work is reviewed and merged.
- `PLAN.md`: the tasks, their order, and what is current.
- `docs/ISSUES.md`: open questions about DESIGN.md.

An implementation session works only inside its component's path on
its own branch (WORKFLOW.md). A gap in DESIGN.md goes into
docs/ISSUES.md, or to the design session as a message when it blocks
the work. Do not guess.

Commits: in oolong, an implementation session commits its own work on
its own branch. This overrides the global "User commits themselves".
A local session does not push; a cloud session pushes only its own
branch. One commit does one thing: one PLAN.md item or one fix, and
it builds and passes the tests on its own. Lockfiles and generated
files get their own `chore:` commit. Only the dependencies listed in
PLAN.md may be added; ask in docs/ISSUES.md for anything else.

## Style

- Go: `gofmt`, lines at most 100 columns with a tab counted as 8.
  `golangci-lint run` with `.golangci.yml` checks both.
- TypeScript: Google TypeScript Style via gts, 2-space indentation,
  80 columns. `.prettierrc` is the gts Prettier configuration. Do not
  change it by hand.
- Shell: tabs (`.editorconfig`).

## Commands

Code is not scaffolded yet. The commands below follow the design and
must be confirmed once `agent/` and `dash/` exist.

Format and lint:

- Go: `cd agent && gofmt -w . && golangci-lint run` (finds
  `../.golangci.yml` by walking up)
- TS/JS/JSON: `npx prettier --write dash bench`

Agent (planned):

- Test: `cd agent && go test ./...`
- Build: `cd agent && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o oolong-linux-amd64 .`

Dash (planned):

- Dev: `cd dash && npx wrangler dev`
- Migrate: `cd dash && npx wrangler d1 migrations apply oolong --local`
- Bench (T2b conformance): start the Worker as in `bench/README.md`,
  then `node --test --test-concurrency=1 bench/`
- Deploy: `cd dash && npx wrangler deploy`
