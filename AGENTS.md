# oolong

Proxy node manager: a Go agent on each VPS (`agent/`) and a Cloudflare
Worker dashboard (`dash/`). `CLAUDE.md` is a symlink to this file.

This is for the maintainer's own use: keep it simple.

- `docs/DESIGN.md`: the design.
- `PLAN.md`: what is left and what is current.

Decide small details yourself and say why in the commit message. Ask
the maintainer only when a choice changes behaviour users see, data,
or security.

Commits: in oolong, a session commits its own work. This overrides
the global "User commits themselves". Do not push; the maintainer
pushes. One commit does one thing and builds and passes the tests on
its own. Lockfiles get their own `chore:` commit. Ask before adding a
dependency not listed in DESIGN.md §13.

## Style

- Go: `gofmt`, lines at most 100 columns with a tab counted as 8.
  `golangci-lint run` with `.golangci.yml` checks both.
- TypeScript: Google TypeScript Style via gts, 2-space indentation,
  80 columns. `.prettierrc` is the gts Prettier configuration. Do not
  change it by hand.
- Shell: tabs (`.editorconfig`).

## Commands

Format and lint:

- Go: `cd agent && gofmt -w . && golangci-lint run` (finds
  `../.golangci.yml` by walking up)
- TS/JS/JSON: `npx prettier --write dash bench`

Agent:

- Test: `cd agent && go test -race ./...`. The tests that run real
  binaries need `OOLONG_XRAY_BIN` and `OOLONG_SINGBOX_BIN`.
- Build: `cd agent && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o oolong-linux-amd64 .`

Dash:

- Dev: `cd dash && npx wrangler dev`
- Migrate: `cd dash && npx wrangler d1 migrations apply oolong --local`
- Check: `cd dash && npm run typecheck && npm run lint && npm test`
- Bench (sync and subscription): start the Worker as in `bench/README.md`,
  then `node --test --test-concurrency=1 bench/`
- Deploy: `cd dash && npx wrangler deploy`
