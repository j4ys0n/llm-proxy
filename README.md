# LLM Proxy 1.7

A single-instance OpenAI-compatible gateway with a Vue admin console. The gateway handles authenticated `GET /v1/models` and JSON `POST /v1/*` requests containing a model. The console at `/admin` manages inference keys, upstreams, routing and usage.

## Upgrade from 1.5.4

Keep the running instance in place while preparing a **separate deployment directory**. Back up the original Compose file, environment, certificates, Nginx configuration and data. Use a copy of the mounted directories for the new instance. Keep the original image available for rollback.

1. In the new directory, use this release's Compose file. Copy your existing `.env`, including `TARGET_URLS`. Set `AUTH_USERNAME` and a fresh, unique `AUTH_PASSWORD` of at least 12 characters. Remove `JWT_SECRET`. The gateway no longer signs or verifies JWTs. Leave `COOKIE_SECURE` enabled on HTTPS. The Compose file mounts `.env` read-only. Explicit process variables take precedence.
2. Create the directories and pull the published image.

   ```sh
   mkdir -p data nginx certs
   chmod 700 data
   chmod 600 .env
   docker compose pull llmp
   ```

3. Import each existing **client** bearer key once. Do this locally on the Docker host, before switching traffic. Use a descriptive label. The prompt hides input. Paste only the token, without the word Bearer.

   ```sh
   bash scripts/import-key "personal"
   ```

   The command starts a one-off container without publishing ports. It reads the key from stdin and stores its SHA-256 digest in the mounted database. It never grants admin rights. Keys must be unique, high-entropy strings. Import only keys you recognize. Anyone holding the same string can use it until revoked. No other JWT is trusted, even if signed with the old secret. If you used 1.6.1, import its active keys individually too. Its CSV history and JSON files are not loaded. Keep old plaintext backups private.

4. Update the **mounted** Nginx configuration. The template in `src/static/nginx-server-template.conf` does not overwrite existing files. Keep the existing TLS certificate paths and public inference location. Replace the old admin location matcher with the following line, preserving your trusted IP allowlist and final `deny all;` inside the block.

   ```nginx
   location ~ ^/(admin|keys|auth|nginx|api|static)(/|$) {
   ```

   Use `proxy_pass http://127.0.0.1:8080;` inside both locations. Remove wildcard CORS headers. Avoid logging request bodies or authorization headers. Validate before switching. For a new installation, provide a certificate and render the template with your hostname and explicit admin allow rules. A blank allowlist denies all admin access through Nginx.

   ```sh
   docker compose run --rm --no-deps llmp nginx -t
   docker compose run --rm --no-deps -p 127.0.0.1:18080:8080 llmp
   ```

5. Test on the Docker host at `http://localhost:18080/admin` or via an SSH tunnel to that loopback port. Use HTTPS for remote access. Check the upstream list, test connections and verify an existing client against `http://localhost:18080/v1`. Verify usage after an inference call. Stop the temporary container before the cutover.
6. Stop the old instance, then use `docker compose up -d llmp` in the new directory. Compose publishes 443 and binds 8080 to host loopback only. Verify HTTPS, the old key, streaming and a new key. If rollback is required, stop the new service and restore the **original** Compose project and files. Restrict access to the old deployment because its default authentication may still be active. Keys created in 1.7 will not work on 1.5.4.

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
