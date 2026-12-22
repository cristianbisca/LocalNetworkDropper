# 📡 LND - Local Network File & Clip Dropper

> Zero-config local web utility for sharing files, text snippets, and clipboard content across devices on the same network — no cloud services required. **Authentication via single sign-on (authentik OIDC + TOTP MFA) — required since 2026-12-22.**

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D18-green.svg)

## ✨ Features

- **📥 Drag & Drop File Sharing** — Drop files from any device onto the web interface to share them with all connected devices
- **📋 Shared Clipboard** — Real-time synchronized clipboard buffer across all connected devices
- **✏️ Text Snippets** — Share links, code snippets, or any text instantly
- **🔐 Single Sign-On (required)** — authentik OIDC with TOTP MFA (Google Authenticator). The legacy username/password login was **removed 2026-12-22**; the auth layer is the vendored `lib/express-sso.js` middleware (see [SSO Integration](#-sso-integration-2026-12-22))
- **🔍 mDNS Device Discovery** — Auto-discovers other LND instances on the local network via multicast DNS
- **⚡ WebSocket Real-Time Sync** — Instant updates across all connected browser tabs/devices
- **🌙 Dark Theme UI** — Clean, responsive interface that works on desktop and mobile
- **🔒 Local Only** — Everything stays on your local network. No external servers, no tracking

## 🚀 Quick Start

```bash
# Install dependencies
npm install

# Configure SSO (copy .env.example and fill in the OIDC_* values — REQUIRED)

# Start the server
npm start
```

> **SSO-only build**: if any `OIDC_*` env var is missing, the server still starts
> (fail-soft) but every login attempt answers `503` until they are set.

The server will display access URLs for all network interfaces:

```
╔══════════════════════════════════════════════════════════╗
║         LND - Local Network File & Clip Dropper          ║
╠══════════════════════════════════════════════════════════╣
║  Device: myhost-a1b2c3d4                                ║
║  Port:   4200                                           ║
╠══════════════════════════════════════════════════════════╣
║  Access URLs:                                           ║
║  http://192.168.1.100:4200                              ║
╚══════════════════════════════════════════════════════════╝
```

Open any of these URLs on devices connected to the same network.

## 📖 Usage

### Sharing Files

1. Sign in with your BSK account (single sign-on overlay)
2. Drag & drop files onto the drop zone, or click to "Browse Files"
3. All connected devices receive a notification with download link

### Shared Clipboard

1. Switch to the "Clipboard" tab
2. Type or paste text in the Clipboard tab
3. Changes auto-sync to all connected devices after ~800ms of inactivity
4. Use the Copy button to copy the current clipboard to your device's system clipboard

### Sharing Text Snippets

1. Switch to the "Share Text" tab
2. Enter an optional title and the text content
3. Click "Share Text" (or press Ctrl+Enter)
4. All connected devices receive the snippet in their Received tab

## ⚙️ Configuration

Copy `.env.example` to `.env` and adjust settings:

```bash
cp .env.example .env
```

| Environment Variable | Default | Description |
|---|---|---|
| `LND_PORT` | `4200` | Port to listen on |
| `OIDC_ISSUER_URL` | _(required)_ | authentik **per-app issuer URL**: `https://auth.bsk-software.ro/application/o/lnd` — authentik serves OIDC discovery per app slug, NOT at the root (the "LND" app must exist first) |
| `OIDC_CLIENT_ID` | _(required)_ | Client ID of the "LND" OAuth2/OpenID Provider app in authentik |
| `OIDC_CLIENT_SECRET` | _(required)_ | Client secret of that app (confidential client) |
| `LND_DEBUG` | `false` | Enable verbose debug logging (`true` or `1`) |

> **SSO is required.** The legacy `LND_USER`/`LND_PASSWORD` login was removed 2026-12-22.
> Missing `OIDC_*` values = fail-soft: server runs, logins answer `503`, `/api/health` stays green.

## 🏗️ Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    LND Server                           │
│  ┌──────────┐ ┌───────────┐ ┌────────────────────────┐  │
│  │ Express  │ │ WebSocket │ │ mDNS Discovery         │  │
│  │ HTTP     │ │ Real-time │ │ multicast-dns          │  │
│  │ API      │ │ sync      │ │                        │  │
│  └────┬─────┘ └─────┬─────┘ └────────────────────────┘  │
│       │             │                                   │
│  ┌────▼─────────────▼────────────────────────────────┐  │
│  │ SSO layer: lib/express-sso.js (vendored)          │  │
│  │ OIDC code+PKCE → authentik → opaque session       │  │
│  │ tokens (X-LND-Token header / ws?token=)           │  │
│  └───────────────────────┬───────────────────────────┘  │
│                          │                              │
│  ┌───────────────────────▼───────────────────────────┐  │
│  │ In-Memory Store                                   │  │
│  │  • Clipboard Buffer     • Items Queue             │  │
│  │  • Connected Clients                                  │
│  └───────────────────────────────────────────────────┘  │
└──────────────────────────┬──────────────────────────────┘
                           │ OIDC (authorization code + PKCE)
                   ┌───────▼────────┐
                   │ authentik (BSK)│  password + TOTP MFA
                   └────────────────┘
```

### Tech Stack
- **Backend**: Node.js + Express (HTTP API) + `ws` (WebSocket server) + `openid-client@5` (OIDC, via the vendored SSO middleware)
- **Frontend**: Vanilla JavaScript, HTML5, CSS3 (zero build step)
- **Discovery**: `multicast-dns` for mDNS/Zeroconf device discovery
- **File Uploads**: `multer` for multipart form handling

### API Endpoints

All endpoints (except those marked public) require a valid SSO session (`X-LND-Token` header).

| Method | Path | Description | Auth Required |
|---|---|---|---|
| `GET` | `/api/auth/status` | SSO status probe (`{authRequired, sso, configured, loginUrl}`) | No |
| `GET` | `/api/auth/login` | Starts the OIDC login (302 → authentik) | No |
| `GET` | `/api/auth/callback` | OIDC callback (redirects to `/#sso_token=…`) | No |
| `GET` | `/api/auth/session` | Current session user (`{user}`) | Yes |
| `POST` | `/api/auth/logout` | Invalidate the session token | Yes |
| `GET` | `/api/health` | Health check (public — Docker healthcheck/monitoring) | No |
| `GET` | `/api/info` | Server info, local IPs, client count | Yes |
| `GET` | `/api/items` | List last 50 received items | Yes |
| `POST` | `/api/items/clear` | Clear all items | Yes |
| `DELETE` | `/api/items/:id` | Delete a specific item | Yes |
| `GET` | `/api/clipboard` | Get current clipboard content | Yes |
| `POST` | `/api/clipboard` | Set clipboard (`{ text: "..." }`) | Yes |
| `POST` | `/api/upload` | Upload file (multipart/form-data) | Yes |
| `POST` | `/api/text` | Share text snippet (`{ text, title }`) | Yes |
| `GET` | `/api/download/:fileName` | Download an uploaded file | Yes |

### SSO Flow (OIDC authorization code + PKCE)

```
1. User opens LND → login overlay → "🔐 Sign in with BSK"
2. Browser → GET /api/auth/login → 302 to authentik (password + TOTP MFA)
3. authentik → GET /api/auth/callback?code&state
   → middleware validates one-time state + PKCE verifier + nonce,
     exchanges the code, creates an opaque LND session token (24 h)
4. Browser redirected to /#sso_token=<token>
   → frontend stores it (localStorage `lnd_token`), strips the hash
5. API calls carry X-LND-Token: <token>; WebSocket uses ws://…?token=<token>
```

Redirect URIs registered in the authentik "LND" app (strict match; the middleware
enforces the same allowlist server-side):

- `https://lnd.bsk-software.ro/api/auth/callback`
- `http://192.168.66.51:13010/api/auth/callback`
- `http://localhost:4321/api/auth/callback` (local dev)

> After "Sign Out", the authentik SSO session may still be alive — the next
> "Sign in with BSK" can skip the credential prompt. Standard SSO behaviour.

### WebSocket Messages

The client appends the session token as a query parameter: `ws://host:port?token=xxx`.
Connections without a valid token are rejected (401).

**Client → Server:**
```json
{ "type": "clipboard_update", "payload": { "text": "hello" } }
{ "type": "text_share", "payload": { "text": "hi", "title": "greeting" } }
{ "type": "ping" }
```

**Server → Client:**
```json
{ "type": "init", "payload": { "clientId", "deviceName", "clipboard", "items", "clientCount" } }
{ "type": "clipboard_update", "payload": { "text", "timestamp" } }
{ "type": "new_item", "payload": { "item" } }
{ "type": "client_connected", "payload": { "clientId", "deviceName", "clientCount" } }
{ "type": "client_disconnected", "payload": { "clientId", "deviceName", "clientCount" } }
```

## 📁 Project Structure

```
LocalNetworkDropper/
├── .env.example          # Environment variables template (OIDC_* required)
├── package.json          # Dependencies and scripts
├── server.js             # Express + WebSocket server (SSO via lib/express-sso.js)
├── lib/
│   └── express-sso.js    # Vendored OIDC SSO middleware — bsk-sso-middleware v1.0.0, DO NOT EDIT
├── Dockerfile            # Multi-stage Docker build (builder + runtime)
├── docker-compose.yml    # Bridge network compose config (Portainer-ready)
├── docker-compose.host.yml  # Host network compose config (mDNS)
├── .dockerignore         # Files excluded from Docker context
├── public/
│   ├── index.html        # Main UI (SSO login overlay)
│   ├── styles.css        # Dark theme styling
│   └── app.js            # Frontend logic (SSO fragment pickup, token handling)
└── uploads/              # Temporary file storage (auto-cleaned)
```

## 🔒 Security Notes

- SSO session tokens are opaque (32 random bytes), validated against a server-side
  in-memory store — **lost on container restart** (users simply sign in again)
- The token is delivered via URL **fragment** after the OIDC callback (never sent to
  the server, never in Referer), stored in `localStorage`, and stripped from the
  address bar immediately
- File downloads are protected against directory traversal attacks
- Maximum file size: 100MB per file
- Uploaded files are auto-deleted after 24 hours
- Internet-facing origins must use HTTPS (`lnd.bsk-software.ro`); LAN origins run HTTP (homelab trade-off)
- The Docker container runs as a non-root user (`appuser`) for added security
- Brute-force protection now lives in authentik (lockout/MFA), not in LND

## 🐳 Docker Deployment

### Dockerfile Overview

The project uses a multi-stage Docker build for optimized image size and security:

| Stage | Purpose |
|---|---|
| `builder` | Installs production dependencies with layer caching (`npm ci`) |
| `runtime` | Minimal runtime image running as a **non-root user** (`appuser`); copies `server.js`, `lib/`, `public/` |

The base image is `node:22-alpine`, supporting multi-arch builds (`amd64`, `arm64`, `armv7`).

### Quick Start

```bash
# Configure .env (OIDC_* values — REQUIRED), then:
docker compose up -d --build

# Access at http://<your-ip>:4200
```

### Multi-Architecture Builds

```bash
# Build for multiple platforms with Docker Buildx
docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 -t lnd-dropper:latest .

# Build and push to a registry
docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 -t yourregistry/lnd-dropper:latest --push .

# Build for Raspberry Pi (arm/v7)
docker buildx build --platform linux/arm/v7 -t lnd-dropper:armv7 --load .
```

> **Note:** To push to a registry you need to be logged in (`docker login`). Use
> `--load` to load the image into local Docker instead.

### Host Network Mode (Recommended for mDNS)

mDNS device discovery requires multicast traffic, which may not work through bridge networking. For Hass OS or Raspberry Pi deployments, enable host network mode.

**Option 1:** Use the included `docker-compose.host.yml`:

```bash
docker compose -f docker-compose.host.yml up -d --build
```

**Option 2:** Edit `docker-compose.yml` and uncomment `network_mode: host`:

```yaml
services:
  lnd:
    # ... other settings ...
    network_mode: host
```

> **Note:** With `network_mode: host`, the container uses the host's network directly.
> The `ports` mapping is not needed since the container listens on the host port.

### Compose Files Comparison

| File | Network Mode | Use Case |
|---|---|---|
| `docker-compose.yml` | Bridge (default) | Standard deployments, port-mapped access |
| `docker-compose.host.yml` | Host | mDNS discovery, Hass OS, Raspberry Pi |

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `LND_PORT` | `4200` | Port to listen on |
| `OIDC_ISSUER_URL` | _(required)_ | authentik per-app issuer URL (`https://auth.bsk-software.ro/application/o/lnd`) |
| `OIDC_CLIENT_ID` | _(required)_ | "LND" app client ID in authentik |
| `OIDC_CLIENT_SECRET` | _(required)_ | "LND" app client secret |
| `LND_DEBUG` | `false` | Verbose debug logging |

### Deploy via Portainer (Git Repository)

This stack is deployed through **Portainer** using the Git repository:

1. **Stacks** → **lnd-dropper** (existing stack, id 3 on vm1) → the compose file comes from this repo
2. **Environment variables** (Portainer stack Env — required):
   - `OIDC_ISSUER_URL` → `https://auth.bsk-software.ro`
   - `OIDC_CLIENT_ID` → from the authentik "LND" app
   - `OIDC_CLIENT_SECRET` → from the authentik "LND" app (paste directly — never through chat)
3. **Cutover order matters**: register the redirect URIs in the authentik app and set the
   stack Env **before** redeploying this repo's code — the new build is SSO-only and
   fail-soft (503 on login) without the env values.
4. To update: push to this repo → Portainer → **Update the stack** (redeploy / Pull & Restart).

> Portainer environment variables take precedence over any `.env` file.

### Volume Persistence

Uploaded files are persisted via a Docker named volume `lnd_uploads`. Files are still auto-cleaned after 24 hours by the application.

```yaml
volumes:
  - lnd_uploads:/app/uploads    # Named volume -> Container path
```

### Health Check

The container health-checks the **public** `/api/health` endpoint every 30 seconds
(no auth — SSO sessions cannot be used by a healthcheck):

```bash
# Check health status
docker inspect --format='{{.State.Health.Status}}' lnd-dropper

# View health logs
docker inspect --format='{{range .State.Health.Log}}{{.Output}}{{end}}' lnd-dropper
```

### Docker Commands Reference

```bash
# Build image only
docker compose build

# Build and run
docker compose up -d --build

# Stop and remove containers
docker compose down

# View logs
docker compose logs -f lnd

# Rebuild and restart (after code changes)
docker compose up -d --build

# Remove containers and volumes (clean slate)
docker compose down -v

# Execute command inside running container
docker exec -it lnd-dropper sh
```

## 🔑 SSO Integration (2026-12-22)

- **Auth layer**: `lib/express-sso.js` — vendored copy of **bsk-sso-middleware v1.0.0**
  (private repo `github.com/cristianbisca/bsk-sso-middleware`; local source `C:\AI\bsk-sso-middleware`).
  **Never edit the vendored copy.**
  Sync = re-copy from the canonical repo, commit with message `sync express-sso v<X.Y.Z>`.
  The middleware README (in that repo) documents adoption for the other homelab apps.
- **Dependency**: `openid-client@^5` — **pinned to major 5**; v6+ was rewritten on
  `oauth4webapi` and removed the classic API the middleware uses.
- **Legacy login removed**: the old `LND_USER`/`LND_PASSWORD` mechanism (Basic auth,
  rate-limited `/api/auth/login`, password overlay) was deleted in the commit
  *"feat: replace username/password auth with OIDC SSO"* — `git revert` that commit to
  restore it (this is the clean-removal path if the SSO experiment is abandoned).
- **Authentik side**: "LND" OAuth2/OpenID Provider application (confidential client),
  redirect URIs as listed above, access restricted via group + Group Membership policy.
  Client credentials live in the Portainer stack Env.
- **Homelab context**: authentik 2026.11.1 runs on vm0 (Portainer git stack id 55,
  repo `cristianbisca/myAuthentik`); exposed at `https://auth.bsk-software.ro` via NPM.

## 📄 License

MIT
