# gitea-dash

A real-time CI/CD dashboard for [Gitea](https://gitea.com) instances. Single-file Node.js app with zero frontend dependencies — serves a fully interactive dashboard from one `gitea-dash.js` file.

![Dashboard](docs/dashboard-mock.svg)

## Features

**At a Glance**
- Pipeline status grid with live health indicators
- 24-hour deploy timeline with color-coded events
- Stats bar: pipeline count, success rate, active runs, runner health, branch hygiene
- Kiosk mode for wall-mounted displays

**Failures**
- Dedicated failures page with full detail table
- Sortable columns (repo, workflow, run, branch, actor, duration, time)
- Filter by text search and ack status (All / Unacked / Acked)
- Ack individual failures or bulk "Ack All"
- Re-run failed workflows directly from the dashboard
- Infinite scroll

![Failures](docs/failures-mock.svg)

**Pipeline History**
- Build history blocks (last 10 runs per pipeline)
- Success rate with visual bar
- Average duration and duration trend sparkline
- Deploy frequency sparkline (runs/week over 4 weeks)
- Mean time to recovery (MTTR)
- Flaky pipeline detection (auto-flags oscillating pass/fail)

**Integrations**
- **Jira** — auto-detects issue keys in branch names and commit messages, renders clickable badges linking to your Jira instance
- **SonarQube** — quality gate badges (pass/fail) per repo, auto-discovered by project key
- **Webhooks** — real-time updates via Gitea webhook + SSE push to all connected browsers
- **Browser notifications** — desktop alerts on build failures

**Branch Hygiene**
- Detects orphan branches (no PR), stale-merged branches (merged but not deleted)
- Color-coded age indicators (green < 7d, yellow < 30d, red > 30d)
- Links directly to branches in Gitea

**Runners**
- Live runner status panel (online/offline/busy)
- Labels and runner type visibility
- Stat card with online count

**User Profiles**
- Per-user repo/org filtering via SQLite profiles
- Save named filter presets as dashboard tabs
- Config page for managing repo visibility

**UX**
- Keyboard shortcuts: `R` refresh, `K` kiosk, `/` filter, `1` `2` `3` page nav
- Collapsible sections with persistent state
- Ambient mode: background shifts warmer at night for wall displays
- Sound alerts in kiosk mode (Web Audio API tones on build events)
- Toast notifications on webhook events
- Log viewer for inspecting job output inline

## Quick Start

```bash
# Clone
git clone https://github.com/youruser/gitea-dash.git
cd gitea-dash

# Configure
cp .env.example .env
# Edit .env with your Gitea URL and token

# Run locally
npm install better-sqlite3
GITEA_HOST=https://gitea.example.com GITEA_TOKEN=your_token node gitea-dash.js

# Open http://localhost:4242
```

## Docker

```bash
docker build -t gitea-dash .
docker run -d \
  --name gitea-dash \
  -p 4242:4242 \
  -v gitea-dash-data:/app/data \
  -e GITEA_HOST=https://gitea.example.com \
  -e GITEA_TOKEN=your_token \
  gitea-dash
```

## Pulumi (Docker provider)

```bash
npm install
pulumi config set gitea-dash:domain gitea-dash.example.com
pulumi config set gitea-dash:giteaHost https://gitea.example.com
pulumi config set --secret gitea-dash:giteaToken your_token
pulumi up
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GITEA_HOST` | Yes | Gitea instance URL |
| `GITEA_TOKEN` | Yes | API token (needs `read:organization`, `read:repository`, `read:user`) |
| `GITEA_OWNER` | No | Comma-separated usernames/orgs to include. Empty = auto-discover all |
| `PORT` | No | Dashboard port (default: `4242`) |
| `JIRA_BASE_URL` | No | Jira browse URL (e.g. `https://yourorg.atlassian.net/browse/`) |
| `JIRA_PROJECT_KEYS` | No | Comma-separated project prefixes (e.g. `PROJ,TEAM,OPS`) |
| `SONAR_HOST` | No | SonarQube server URL |
| `SONAR_TOKEN` | No | SonarQube API token |

## Webhooks

For real-time updates, add a Gitea webhook:

1. Go to your org or instance **Settings > Webhooks**
2. Add webhook > Gitea
3. URL: `https://your-dashboard-url/webhook`
4. Content type: `application/json`
5. Events: **Workflow Run** and **Workflow Job**

This enables toast notifications, instant refresh, sound alerts in kiosk mode, and the deploy timeline.

## Architecture

```
gitea-dash.js          # Entire application (~2800 lines)
  ├── HTTP server      # Node.js http module, no frameworks
  ├── Gitea API proxy  # Fetches repos, PRs, runs, branches, runners
  ├── SonarQube proxy  # Quality gate status (optional)
  ├── SQLite DB        # User profiles, repo config, dashboard tabs
  ├── SSE push         # Real-time webhook relay to browsers
  ├── Dashboard HTML   # Single-page app as template literal
  └── Config HTML      # Profile/repo management page

Dockerfile             # Multi-stage build (arm64)
index.ts               # Pulumi IaC (optional)
```

No build step. No bundler. No node_modules in the frontend. The entire UI is a single HTML template literal served by the Node.js process.

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/` | Dashboard |
| `GET` | `/config` | Config page |
| `GET` | `/api/data` | Dashboard data payload |
| `GET` | `/api/config` | Profile config |
| `POST` | `/api/config` | Save profile config |
| `POST` | `/api/login` | Set profile |
| `POST` | `/api/logout` | Clear profile |
| `GET` | `/api/tabs` | List dashboard tabs |
| `POST` | `/api/tabs` | Create tab |
| `DELETE` | `/api/tabs/:id` | Delete tab |
| `POST` | `/api/rerun/:owner/:repo/:workflow` | Re-run workflow |
| `GET` | `/api/logs/:owner/:repo/:runId` | Job logs |
| `GET` | `/api/events` | SSE stream |
| `POST` | `/webhook` | Gitea webhook receiver |

## License

MIT
