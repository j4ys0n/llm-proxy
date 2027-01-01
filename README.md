# LLM Proxy 1.11

A single-instance OpenAI-compatible gateway with a Vue admin console. The gateway serves selected inference routes with bearer authentication. POST requests require a model. The console at `/admin` manages inference keys, upstreams, routing and usage.

## Older Docker hosts with an external reverse proxy

If Node aborts during thread creation on Bookworm, try `ghcr.io/j4ys0n/llm-proxy:1.11.0-bullseye`. Keep your existing port, environment and data mounts. This compatibility image uses Node 24 with Bullseye glibc and omits Nginx and Certbot. Keep `START_NGINX=false` and terminate TLS at the external proxy. Debian [ended Bullseye LTS](https://www.debian.org/releases/bullseye/) in August 2026. Use the standard image when possible. A host PID or memory limit can still prevent startup on either base.

## Model pricing

Open **Pricing** and set separate input and output rates in USD per million tokens for each model. Enter a model ID to price it before first use. Use zero for a free direction (for example, output on embeddings), or clear both fields to remove pricing. The same ID shares rates across servers. The upgrade converts previously saved single rates to equal input and output rates and imports complete route rates where no model price exists.

**Save rates** affects future requests. The gateway captures rates before contacting the upstream. Removing a route or server leaves the saved rates and historical costs intact.

**Backfill** previews one model. **Backfill all eligible** previews every model with saved rates. Confirm to fill only missing costs for successful requests across all dates and keys. Backfill leaves all previously priced requests, including zero-cost requests, untouched. See **Usage → Latest requests → Details** for the applied rates and backfill date.

**Reprice historical usage** is a separate, explicit correction for requests with a stored cost, including zero. Save the new rates, select one or more models in Pricing, optionally specify inclusive local dates, and choose **Preview repricing**. Blank dates include all history. The preview covers all keys, including revoked ones. It excludes failed requests, missing costs and requests without enough token data. To charge for input alone, save an output rate of zero.

Review the per-model and combined amounts, then choose **Confirm repricing**. The server applies the changes together, excluding requests added after the preview. A preview expires after ten minutes, another preview in that session, or a restart. Changed rates or totals require a fresh preview. Request details keep the first recorded price and cost when available, plus the latest repricing time. The dashboard uses the corrected values. Previously emitted Docker logs do not change.

The estimate is `(input tokens × input rate + output tokens × output rate) / 1,000,000`. When rates match, a provider total is sufficient. Embedding requests can use input alone. Duration-only audio stays unpriced.

## Request logs

The gateway writes one JSON line with `event=request` to stdout when each incoming HTTP request finishes or disconnects. This includes admin, discovery, static files, authentication failures, disabled endpoints and rate limits. Requests stopped by an external reverse proxy are visible only in its access logs. Use `docker logs -f --tail 50 llmp` or, with jq:

```sh
docker logs -f --tail 50 llmp | jq -Rrc 'fromjson? | select(.event == "request")'
```

- The gateway creates an `X-Request-ID` and sends it to the client and inference provider. Match it to **Usage → Latest requests → Details**. Timestamps are UTC request start times. Duration includes upload and streaming. Upstream milliseconds measure the wait for response headers. A disconnected request logs 499, a failed upstream stream logs 502 even if HTTP headers already went out.
- Inference details include provider ID and origin, routing decision, model, key label and ID, status, response size, estimated USD and provider-reported usage. Cached and reasoning tokens are breakdowns, not extra tokens. Only attempts to contact an inference provider include model and routing details. Unavailable fields are omitted. Zero counts and false values are retained. Streaming chat clients can request `stream_options.include_usage` where supported.
- The log uses route templates and marks unknown paths as unmatched. It excludes query strings, authorization headers, cookies, request bodies and upstream error bodies. Treat key labels, model IDs and IPs as potentially sensitive. Keep Docker log rotation enabled and protect admin access. The initial setup code still appears in startup logs when setup is required.
- SQLite stores details for inference rows only. Older rows remain readable with blank details. Back up the data directory before upgrading. A downgrade to 1.8.x needs the original database for continued usage recording because those versions insert a fixed number of columns.

### Client IP behind an external proxy

With `START_NGINX=false`, keep the gateway reachable only from your reverse proxy. No proxy address configuration is required. The gateway records the rightmost IP in `X-Forwarded-For` as `clientIp` and the immediate connection address as `peerIp`. Missing or invalid forwarded IPs fall back to the peer. This affects logs and usage records only. A direct client can forge a forwarded address if it can bypass the proxy.

The edge proxy must overwrite the incoming header in both public and private locations:

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

Set `LOG_CLIENT_IP=false` to omit both addresses from future logs and usage records. Existing entries remain.

## Endpoint access

Use [gateway.conf.example](gateway.conf.example) with the bundled Nginx. Replace the example hostname, TLS paths and documentation-only admin address with your real values. Replace old wildcard locations. Keep port 8080 private and restrict direct access to vLLM. This config assumes Nginx sees the real client address. If another proxy sits in front, enforce LAN access there and restrict direct origin access. Never allow the proxy address as a substitute for the client network.

**Endpoints** applies live switches to the gateway and lets individual servers further restrict them. Changes persist in SQLite. Enabled routes still need a bearer key. Server restrictions apply to the selected destination and do not reroute traffic. Disabling model listing does not restrict model use. Use the key's allowed models for that.

- Enabled initially are GET /v1/models and POST /v1/chat/completions, /v1/completions, /v1/audio/speech, /v1/audio/transcriptions and /v1/audio/translations.
- Other listed inference routes including pooling, tokenization, embeddings, messages, stateless responses and batch chat are opt-in. The gateway does not expose control endpoints, stored response retrieval, cancellation or operational diagnostics.
- Transcription and translation require multipart/form-data with a single model and file. The gateway buffers up to 50 MiB per upload. Other requests use JSON with the configured PAYLOAD_LIMIT. Root routes such as /pooling use the provider base without a trailing /v1. Specify the provider API base, not the individual endpoint.
- Before upgrading from 1.7, check for clients using other routes. Unknown paths return 404 and there is no wildcard passthrough. The example allows only supported paths through to the gateway. Do not use the expanded config with older releases.

## Upgrade from 1.5.4

1. Keep your existing mounts, including `.env` and `./data:/app/data`. Set the image to `ghcr.io/j4ys0n/llm-proxy:1.11.0`. Restrict the host mapping for port 8080 to `127.0.0.1:8080:8080`.
2. Use the Nginx config above with your existing TLS paths and trusted admin network. Run `docker compose up -d llmp`.
3. Open `https://your-host/admin`. Sign in with the credentials in the mounted file. If they are missing, short or the old default, enter the one-time code from the container logs and create an administrator. This code expires after 30 minutes or a restart. Restrict access to the logs. A UI-created administrator persists in SQLite and takes precedence over the environment.
4. Choose **API keys → Import existing key** and paste your client key. The browser sends only its hash. Existing clients receive 401 until import. Test an inference call and check Usage. No JWT signing secret is needed.

For uninterrupted access, stage the new container with its own private admin URL and import before switching traffic. The optional CLI importer remains available via `bash scripts/import-key personal`. Retain your previous Compose and Nginx files for rollback.

## Console

- **Upstreams** accepts HTTP(S) API base URLs and optional bearer credentials. A bare host uses `/v1`. Supply the API base path, excluding `/models`. Prefer HTTPS. The admin can reach private network services from this container, so restrict the console to trusted operators. Test connection requests the model list. A provider that lacks discovery can still receive a manually routed model.
- **First startup** seeds servers in order from comma-separated `TARGET_URLS` entries such as `https://host.example/v1|provider-key`. Later changes are made in the UI. An empty list is valid. After verifying migration you can remove `TARGET_URLS` from the new environment. Provider credentials are encrypted with AES-256-GCM using `data/providers.key`. Protect that file and the database together. Access to both permits decryption. A URL change requires clearing or re-entering the credential.
- **Model routes** override automatic discovery. Models refresh every minute. For duplicate IDs the last enabled match wins. Unknown models use the first enabled server, matching the legacy fallback. Pin sensitive models explicitly. A disabled pinned server returns 503. Reassign or remove its routes before deleting it.
- **API keys** supports multiple keys per owner. Save a new secret immediately. Leave the model list empty for full access and the rate limit blank for unlimited requests. Limits use per-process one-minute windows including model listing. Revocation blocks subsequent requests immediately. Admin sessions expire after eight hours or a restart. The old `/auth/token` endpoint is retired.
- **Usage** shows accepted inference requests, HTTP status, duration, provider-reported token counts and estimated USD cost. For streamed chat, request `stream_options.include_usage` when supported by your provider. Missing usage is unknown. Estimates exclude cache discounts and provider-specific fees. Use Pricing to backfill missing estimates. Model discovery, authentication failures and globally blocked endpoints are excluded. Upstream-specific denials count as errors. No prompts or responses are stored. History stays on disk until you manage retention. Back up the whole data directory while stopped, including the encryption key.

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
