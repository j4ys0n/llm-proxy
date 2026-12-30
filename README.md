# LLM Proxy 1.7

A single-instance OpenAI-compatible gateway with a Vue admin console. The gateway handles authenticated `GET /v1/models` and JSON `POST /v1/*` requests containing a model. The console at `/admin` manages inference keys, upstreams, routing and usage.

## Upgrade from 1.5.4

1. Keep your existing mounts, including `.env` and `./data:/app/data`. Set the image to `ghcr.io/j4ys0n/llm-proxy:1.7.1`. Restrict the host mapping for port 8080 to `127.0.0.1:8080:8080`.
2. In your mounted Nginx config, expand the old admin location to `location ~ ^/(admin|keys|auth|nginx|api|static)(/|$) {`. Keep your IP allowlist, TLS and inference routes. Run `docker compose up -d llmp`.
3. Open `https://your-host/admin`. Sign in with the credentials in the mounted file. If they are missing, short or the old default, enter the one-time code from the container logs and create an administrator. This code expires after 30 minutes or a restart. Restrict access to the logs. A UI-created administrator persists in SQLite and takes precedence over the environment.
4. Choose **API keys → Import existing key** and paste your client key. The browser sends only its hash. Existing clients receive 401 until import. Test an inference call and check Usage. No JWT signing secret is needed.

For uninterrupted access, stage the new container with its own private admin URL and import before switching traffic. The optional CLI importer remains available via `bash scripts/import-key personal`. Retain your previous Compose and Nginx files for rollback.

## Console

- **Upstreams** accepts HTTP(S) API base URLs and optional bearer credentials. A bare host uses `/v1`. Supply the API base path, excluding `/models`. Prefer HTTPS. The admin can reach private network services from this container, so restrict the console to trusted operators. Test connection requests the model list. A provider that lacks discovery can still receive a manually routed model.
- **First startup** seeds servers in order from comma-separated `TARGET_URLS` entries such as `https://host.example/v1|provider-key`. Later changes are made in the UI. An empty list is valid. After verifying migration you can remove `TARGET_URLS` from the new environment. Provider credentials are encrypted with AES-256-GCM using `data/providers.key`. Protect that file and the database together. Access to both permits decryption. A URL change requires clearing or re-entering the credential.
- **Model routes** override automatic discovery. Models refresh every minute. For duplicate IDs the last enabled match wins. Unknown models use the first enabled server, matching the legacy fallback. Pin sensitive models explicitly. A disabled pinned server returns 503. Reassign or remove its routes before deleting it.
- **API keys** supports multiple keys per owner. Save a new secret immediately. Leave the model list empty for full access and the rate limit blank for unlimited requests. Limits use per-process one-minute windows including model listing. Revocation blocks subsequent requests immediately. Admin sessions expire after eight hours or a restart. The old `/auth/token` endpoint is retired.
- **Usage** shows accepted inference requests, HTTP status, duration, provider-reported token counts and estimated USD cost. For streamed chat, request `stream_options.include_usage` when supported by your provider. Missing usage is unknown. Only requests with both token counts and both configured rates have a cost estimate. Estimates exclude cache discounts and provider-specific fees. Rates are applied when the request runs. Model discovery, authentication failures and policy denials are excluded. No prompts or responses are stored. History stays on disk until you manage retention. Back up the whole data directory while stopped, including the encryption key.

## Local development

Use Node 24.15+ and Yarn Classic. Copy `example.env` to `.env` and fill in credentials. For local HTTP only use `COOKIE_SECURE=false` and `START_NGINX=false`. The default bind address outside Docker is loopback. The optional Nginx management API is disabled unless `ENABLE_NGINX_ADMIN=true`. It grants powerful server configuration access. Admin requests need the session cookie and `X-Gateway-Admin: 1`.

```sh
yarn install --frozen-lockfile
yarn --cwd frontend install --frozen-lockfile
yarn build
yarn test
yarn start
```

The local importer is `node dist/import-key.js "label"` with a secret piped to stdin from a trusted secret source. Never put keys on command lines, in source control or in chat.
