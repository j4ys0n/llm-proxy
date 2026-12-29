# LLM Proxy development notes

Read README.md for deployment, migration and commands. The Node 24 entrypoint loads dotenv before constructing the app. Use createApp with a temporary DATA_DIR for tests. Never run tests against a real provider or production database.

- src/app.ts registers the console, admin API and optional Nginx management API.
- src/utils/auth.ts holds opaque, expiring admin sessions.
- src/store.ts owns SQLite inference keys and request metrics. Only exact imported or issued keys are accepted.
- src/providers.ts manages encrypted upstream credentials and discovery.
- src/controllers/llm.ts handles routing, authorization and streaming. src/usage.ts parses bounded copies of usage data.
- frontend/src/App.vue is built by Vite and served under /static/assets.

Keep credentials, prompts, request bodies, local databases and certificates out of logs and Git. Test changes with yarn build and yarn test.
