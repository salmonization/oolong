# oolong

Proxy node manager: a Go agent on each VPS (`agent/`) and a Cloudflare
Worker dashboard (`dash/`). Read `docs/DESIGN.md` before changing
anything, and update it when a design decision changes. `CLAUDE.md` is
a symlink to this file.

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
- TS/JS/JSON: `npx prettier --write dash`

Agent (planned):

- Test: `cd agent && go test ./...`
- Build: `cd agent && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o oolong-linux-amd64 .`

Dash (planned):

- Dev: `cd dash && npx wrangler dev`
- Migrate: `cd dash && npx wrangler d1 migrations apply oolong --local`
- Deploy: `cd dash && npx wrangler deploy`
