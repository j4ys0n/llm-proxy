<script setup>
import { ref, computed, onMounted } from 'vue'
import './style.css'
import Pricing from './Pricing.vue'
const pricing = ref(null)
const tabs = ['Usage', 'API keys', 'Upstreams', 'Model routes', 'Endpoints', 'Pricing']
const endpoints = ref([])
const scope = ref(0)
function endpointEnabled(e) {
  return scope.value === 0 ? e.enabled : e.enabled && !e.excluded.includes(scope.value)
}
function toggleEndpoint(e) {
  const enabled = !endpointEnabled(e)
  run(async () => {
    await api('/api/endpoints', { path: e.path, scope: scope.value, enabled })
    notice.value = e.path + (enabled ? ' enabled.' : ' disabled.')
  })
}
const tab = ref(location.pathname === '/keys' ? 1 : 0)
const signed = ref(false),
  busy = ref(false),
  error = ref(''),
  notice = ref('')
const setup = ref(false),
  ready = ref(false),
  importing = ref(false),
  existing = ref('')
const login = ref({}),
  keys = ref([]),
  providers = ref([]),
  routes = ref([])
const stats = ref({ summary: [], recent: [] }),
  days = ref(7),
  filter = ref('')
const issued = ref(''),
  draft = ref({}),
  server = ref({}),
  route = ref({})
const totals = computed(() =>
  stats.value.summary.reduce(
    (t, r) => {
      for (const k in t) t[k] += r[k] ?? 0
      return t
    },
    { requests: 0, tokens: 0, input: 0, output: 0, cost: 0, errors: 0, metered: 0, priced: 0 }
  )
)
const format = (n) => (n == null ? '—' : n.toLocaleString())
const cost = (n) =>
  n == null ? '—' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 10 })
const date = (n) => new Date(n).toLocaleString()
function reset() {
  signed.value = false
  issued.value = ''
  existing.value = ''
  importing.value = false
  draft.value = {}
  server.value = {}
  route.value = {}
  login.value = {}
  scope.value = 0
  endpoints.value = []
  keys.value = []
  providers.value = []
  pricing.value = null
  routes.value = []
  filter.value = ''
}
async function api(path, body, method = body ? 'POST' : 'GET') {
  const r = await fetch(path, {
    method,
    headers: { 'X-Gateway-Admin': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (r.status === 401) {
    reset()
    throw Error(path === '/auth/login' ? 'Check your credentials.' : 'Please sign in.')
  }
  if (r.status === 204) return
  const data = await r.json().catch(() => null)
  if (!r.ok)
    throw Error(data?.error || (r.status === 429 ? 'Try again in a minute.' : 'Request failed (' + r.status + ')'))
  return data
}
async function load() {
  keys.value = await api('/api/keys')
  const data = await api('/api/providers')
  providers.value = data.providers
  routes.value = data.routes
  if (!providers.value.some((p) => p.id === scope.value)) scope.value = 0
  endpoints.value = await api('/api/endpoints')
  stats.value = await api('/api/analytics?days=' + days.value + '&id=' + filter.value)
  if (tab.value === 5) pricing.value = await api('/api/pricing')
  if (!signed.value && !keys.value.length) tab.value = providers.value.length || location.pathname === '/keys' ? 1 : 2
  signed.value = true
}
async function run(action) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    if (action) {
      const result = await action()
      if (typeof result === 'string') notice.value = result
    }
    if (action !== logout) await load()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}
onMounted(async () => {
  try {
    const status = await api('/auth/status')
    setup.value = status.setup
    if (status.signed) await load()
  } catch (e) {
    error.value = e.message
  } finally {
    ready.value = true
  }
})
async function logout() {
  await api('/auth/logout', {})
  reset()
}
async function signIn() {
  await api(setup.value ? '/auth/setup' : '/auth/login', login.value)
  setup.value = false
  login.value = {}
}
async function copyKey() {
  try {
    await navigator.clipboard.writeText(issued.value)
    notice.value = 'Copied.'
  } catch {
    error.value = 'Select the key and copy it manually.'
  }
}
function toggleImport() {
  existing.value = ''
  importing.value = !importing.value
  if (importing.value && !draft.value.username) draft.value.username = 'Personal'
  error.value = ''
  notice.value = ''
}
async function issue() {
  const { username, rpm, expires, models } = draft.value
  const options = {
    username,
    rpm: rpm || 0,
    expires: expires ? Date.parse(expires) : null,
    models: models
      ? models
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
  }
  if (importing.value) {
    const token = existing.value.trim().replace(/^Bearer\s+/i, '')
    existing.value = ''
    if (!/^[a-zA-Z0-9._~+/-]{32,8192}={0,2}$/.test(token)) throw Error('Paste the complete client key.')
    if (!window.crypto?.subtle) throw Error('Open the console over HTTPS to import a key.')
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    const hash = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
    await api('/api/keys/import', { ...options, hash })
    importing.value = false
    notice.value = 'Existing key imported. Your clients can keep using it.'
  } else issued.value = (await api('/api/keys', options)).key
  draft.value = {}
}
function remove(path, message) {
  if (confirm(message))
    run(async () => {
      await api(path, undefined, 'DELETE')
      server.value = {}
    })
}
async function saveServer() {
  const { base, id, secret, clear } = server.value
  await api('/api/providers', { base, id, secret, clear })
  server.value = {}
  notice.value = 'Server saved. Test the connection to refresh its models.'
}
async function saveRoute() {
  const { model, provider, input, output } = route.value
  const rate = (n) => (n === '' || n == null ? null : Number(n))
  await api('/api/routes', { model, provider, input: rate(input), output: rate(output) })
  route.value = {}
}
function viewUsage(id) {
  filter.value = id
  switchTo(0)
}
function editServer(p, event) {
  server.value = { ...p }
  event.target.closest('section').scrollIntoView()
}
function switchTo(i) {
  if (issued.value && tab.value !== i) {
    if (!confirm('Leave this page? You will not be able to see the new key again.')) return
    issued.value = ''
  }
  existing.value = ''
  pricing.value = null
  tab.value = i
  error.value = ''
  notice.value = ''
  server.value = {}
  run()
}
</script>
<template>
  <header>
    <div class="bar">
      <strong><span class="logo">⇄</span> LLM Proxy</strong>
      <button v-if="signed" @click="run(logout)">Sign out</button>
    </div>
  </header>
  <main>
    <form class="login panel" v-if="ready && !signed" @submit.prevent="run(signIn)">
      <small>Gateway administration</small>
      <h1>{{ setup ? 'Create administrator' : 'Sign in' }}</h1>
      <template v-if="setup">
        <p>Enter the one-time setup code from the container logs. It expires after 30 minutes.</p>
        <label
          >Setup code<input type="password" required v-model.trim="login.code" autocomplete="one-time-code"
        /></label>
      </template>
      <label>Username<input required autocomplete="username" v-model="login.username" /></label>
      <label
        >Password<input
          required
          type="password"
          :autocomplete="setup ? 'new-password' : 'current-password'"
          :minlength="setup ? 12 : 1"
          :placeholder="setup ? 'At least 12 characters' : ''"
          v-model="login.password"
      /></label>
      <button class="primary" :disabled="busy">{{ setup ? 'Create administrator' : 'Sign in' }}</button>
    </form>
    <nav v-if="signed">
      <button v-for="(label, i) in tabs" :key="label" :class="{ active: tab === i }" @click="switchTo(i)">
        {{ label }}
      </button>
    </nav>
    <p role="alert" v-if="error">{{ error }}</p>
    <p role="status" v-if="notice">{{ notice }}</p>
    <template v-if="signed">
      <div class="bar">
        <h1>{{ tabs[tab] }}</h1>
        <button @click="run()" :disabled="busy">{{ busy ? 'Loading…' : 'Refresh' }}</button>
      </div>
      <Pricing
        v-if="tab === 5 && pricing"
        :data="pricing"
        :providers="providers"
        :routes="routes"
        :busy="busy"
        :api="api"
        :run="run"
      />
      <section v-if="tab === 4">
        <div class="panel">
          <label
            >Apply changes to
            <select v-model="scope" :disabled="busy" @change="notice = ''">
              <option :value="0">Entire gateway</option>
              <option v-for="p in providers" :key="p.id" :value="p.id">{{ p.base }}</option>
            </select>
          </label>
          <p v-if="!scope">
            Enabled endpoints require an inference key. Changes apply immediately to all servers unless restricted
            below. Enable only what your clients use.
          </p>
          <p v-else>
            Restrict this server further. A disabled gateway endpoint cannot be enabled here. Model discovery controls
            listing only.
          </p>
          <div v-for="e in endpoints" :key="e.path" class="bar endpoint">
            <div>
              <strong>{{ e.label }}</strong>
              <div class="route">{{ e.method }} {{ e.path }}</div>
              <small v-if="!scope && e.excluded.length">Blocked on {{ e.excluded.length }} upstream(s)</small>
            </div>
            <button
              role="switch"
              :aria-label="e.path"
              :aria-checked="endpointEnabled(e)"
              :disabled="busy || (!!scope && !e.enabled)"
              @click="toggleEndpoint(e)"
            >
              {{ scope && !e.enabled ? 'Off globally' : endpointEnabled(e) ? 'Enabled' : 'Disabled' }}
            </button>
          </div>
        </div>
        <p>
          Only listed inference routes can be enabled. Diagnostics, server controls and response retrieval stay blocked.
        </p>
      </section>
      <section v-if="tab === 0">
        <div class="filters">
          <select aria-label="API key" v-model="filter" @change="run()">
            <option value="">All keys</option>
            <option v-for="k in keys" :value="k.id">{{ k.username }} · {{ k.id.slice(0, 8) }}</option>
          </select>
          <select aria-label="Period" v-model="days" @change="run()">
            <option v-for="n in [1, 7, 30, 90, 365]" :value="n">Last {{ n === 1 ? '24 hours' : n + ' days' }}</option>
          </select>
        </div>
        <div class="metrics">
          <div
            v-for="[title, n] in [
              ['Requests', format(totals.requests)],
              ['Errors', format(totals.errors)],
              ['Tokens', totals.metered ? format(totals.tokens) : '—'],
              ['Est. cost', totals.priced ? cost(totals.cost) : '—']
            ]"
            class="panel"
          >
            <small>{{ title }}</small
            ><b>{{ n }}</b>
          </div>
        </div>
        <p>
          Token counts available for {{ totals.metered }} of {{ totals.requests }} requests. Cost includes
          {{ totals.priced }} priced requests.
        </p>
        <h2>By key and model</h2>
        <div class="panel scroll">
          <table>
            <thead>
              <tr>
                <th v-for="h in ['Key', 'Model', 'Requests', 'Errors', 'Avg. ms', 'Input', 'Output', 'Est. cost']">
                  {{ h }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in stats.summary">
                <td>{{ r.username }} · {{ r.keyId.slice(0, 8) }}</td>
                <td>{{ r.model }}</td>
                <td>{{ r.requests }}</td>
                <td>{{ r.errors }}</td>
                <td>{{ r.latency }}</td>
                <td>{{ format(r.input) }}</td>
                <td>{{ format(r.output) }}</td>
                <td>{{ cost(r.cost) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="!stats.summary.length">No inference requests in this period.</p>
        </div>
        <h2>Latest requests</h2>
        <div class="panel scroll">
          <table>
            <thead>
              <tr>
                <th
                  v-for="h in [
                    'Time',
                    'Key',
                    'Model',
                    'HTTP',
                    'Duration',
                    'Input',
                    'Output',
                    'Total',
                    'Client IP',
                    'Endpoint',
                    'Est. cost',
                    'Details'
                  ]"
                >
                  {{ h }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in stats.recent">
                <td>{{ date(r.started) }}</td>
                <td>{{ r.username }} · {{ r.keyId.slice(0, 8) }}</td>
                <td>{{ r.model }}</td>
                <td>{{ r.status }}</td>
                <td>{{ r.duration }} ms</td>
                <td>{{ format(r.input) }}</td>
                <td>{{ format(r.output) }}</td>
                <td>{{ format(r.details?.totalTokens) }}</td>
                <td>{{ r.details?.clientIp ?? '—' }}</td>
                <td>{{ r.endpoint }}</td>
                <td>{{ cost(r.cost) }}</td>
                <td>
                  <details v-if="r.details">
                    <summary>{{ r.details.upstream || 'Request' }} {{ r.details.upstreamStatus ?? '' }}</summary>
                    <div v-if="r.details.requestId">Request ID · {{ r.details.requestId }}</div>
                    <div v-if="r.details.ratePerMillion != null">
                      Rate · {{ cost(r.details.ratePerMillion) }} / 1M tokens
                    </div>
                    <div v-if="r.details.backfilledAt">Backfilled · {{ date(r.details.backfilledAt) }}</div>
                    <div v-if="r.details.failure">Failure · {{ r.details.failure }}</div>
                    <div v-if="r.details.routing">Server #{{ r.details.providerId }} · {{ r.details.routing }}</div>
                    <div v-if="r.details.upstreamMs != null">Upstream headers · {{ r.details.upstreamMs }} ms</div>
                    <div v-if="r.details.responseBytes != null">
                      Response · {{ format(r.details.responseBytes) }} bytes
                    </div>
                    <div v-if="r.details.stream">Streamed response</div>
                    <div v-if="r.details.audioSeconds != null">Audio · {{ r.details.audioSeconds }} s</div>
                    <div v-if="r.details.cachedTokens != null">
                      Cached tokens · {{ format(r.details.cachedTokens) }}
                    </div>
                    <div v-if="r.details.reasoningTokens != null">
                      Reasoning tokens · {{ format(r.details.reasoningTokens) }}
                    </div>
                  </details>
                  <span v-else>—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section v-if="tab === 1">
        <div v-if="issued" class="panel">
          <h2>Save this key now</h2>
          <p>It cannot be displayed again.</p>
          <code>{{ issued }}</code
          ><button @click="copyKey">Copy key</button><button @click="issued = ''">Done</button>
        </div>
        <form v-else class="panel" @submit.prevent="run(issue)">
          <div class="bar">
            <h2>{{ importing ? 'Import an existing key' : 'Create an inference key' }}</h2>
            <button type="button" @click="toggleImport">
              {{ importing ? 'Create a new key' : 'Import existing key' }}
            </button>
          </div>
          <template v-if="importing">
            <p>
              Paste the key your client already uses. Only its hash is sent to the gateway. This grants inference access
              only.
            </p>
            <label>Existing API key<input type="password" autocomplete="off" v-model="existing" required /></label>
          </template>
          <div class="grid">
            <label
              >Owner or label<input required maxlength="100" v-model.trim="draft.username" placeholder="Name"
            /></label>
            <label
              >Allowed models<input v-model="draft.models" placeholder="All models, or comma-separated IDs"
            /></label>
            <label
              >Requests per minute<input type="number" min="0" placeholder="Unlimited" v-model="draft.rpm"
            /></label>
            <label>Expires locally<input type="datetime-local" v-model="draft.expires" /></label>
          </div>
          <button class="primary" :disabled="busy">{{ importing ? 'Import key' : 'Create key' }}</button>
        </form>
        <h2>Issued keys</h2>
        <p v-if="!keys.length">No keys yet.</p>
        <article v-for="k in keys" :key="k.id" class="panel">
          <div class="bar">
            <strong>{{ k.username }} · {{ k.id.slice(0, 8) }}</strong> <span v-if="k.revoked">Revoked</span
            ><span v-else-if="k.expires && k.expires <= Date.now()">Expired</span>
            <button v-else class="danger" @click="remove('/api/keys/' + k.id, 'Revoke this key immediately?')">
              Revoke
            </button>
          </div>
          <p>
            {{ k.models.join(', ') || 'All models' }} · {{ k.rpm ? k.rpm + ' RPM' : 'Unlimited' }} ·
            {{ k.expires ? 'Expires ' + date(k.expires) : 'No expiry' }}
          </p>
          <button @click="viewUsage(k.id)">View usage</button>
        </article>
      </section>
      <section v-if="tab === 2">
        <form class="panel" @submit.prevent="run(saveServer)">
          <h2>{{ server.id ? 'Edit' : 'Add' }} upstream</h2>
          <div class="grid">
            <label
              >API base URL<input required type="url" v-model.trim="server.base" placeholder="https://host.example/v1"
            /></label>
            <label
              >Provider API key<input
                type="password"
                autocomplete="new-password"
                v-model.trim="server.secret"
                :disabled="server.clear"
                :placeholder="server.hasKey ? 'Leave blank to keep' : 'Optional'"
            /></label>
          </div>
          <label v-if="server.hasKey"><input type="checkbox" v-model="server.clear" /> Remove saved credential</label>
          <button class="primary" :disabled="busy">{{ server.id ? 'Save changes' : 'Add server' }}</button>
          <button v-if="server.id" type="button" @click="server = {}">Cancel</button>
        </form>
        <button v-if="providers.length && !keys.length" @click="switchTo(1)">Continue to API keys</button>
        <h2>Configured servers</h2>
        <p>The first enabled server receives requests for unknown models. A test fetches its model list.</p>
        <p v-if="!providers.length">Add a server to start routing requests.</p>
        <article v-for="p in providers" :key="p.id" class="panel">
          <div class="bar">
            <strong>{{ p.base }}</strong
            ><span class="pill">{{ p.enabled ? p.status : 'Disabled' }}</span>
          </div>
          <p>{{ p.hasKey ? 'Credential saved' : 'No credential' }} · {{ p.models.length }} models</p>
          <details v-if="p.models.length">
            <summary>Show models</summary>
            <p>{{ p.models.join(', ') }}</p>
          </details>
          <button @click="editServer(p, $event)">Edit</button>
          <button
            @click="
              run(async () => {
                notice = (await api('/api/providers/' + p.id + '/test', {})).status
              })
            "
          >
            Test connection
          </button>
          <button @click="run(() => api('/api/providers', { id: p.id, base: p.base, enabled: !p.enabled }))">
            {{ p.enabled ? 'Disable' : 'Enable' }}
          </button>
          <button class="danger" @click="remove('/api/providers/' + p.id, 'Remove ' + p.base + '?')">Remove</button>
        </article>
      </section>
      <section v-if="tab === 3">
        <form class="panel" @submit.prevent="run(saveRoute)">
          <h2>Route a model</h2>
          <p>
            Pin a model to a server to override discovery. Optional split rates apply only if no flat rate is set in
            Pricing.
          </p>
          <div class="grid">
            <label>Model ID<input required list="models" v-model.trim="route.model" /></label>
            <datalist id="models"><option v-for="m in providers.flatMap((p) => p.models)" :value="m" /></datalist>
            <label
              >Upstream<select required v-model="route.provider">
                <option v-for="p in providers" :value="p.base">{{ p.base }}</option>
              </select></label
            >
            <label
              >Input USD / million tokens<input
                type="number"
                min="0"
                step="any"
                inputmode="decimal"
                :value="route.input"
                @input="route.input = $event.target.value"
            /></label>
            <label
              >Output USD / million tokens<input
                type="number"
                min="0"
                step="any"
                inputmode="decimal"
                :value="route.output"
                @input="route.output = $event.target.value"
            /></label>
          </div>
          <button class="primary" :disabled="busy">Save route</button>
        </form>
        <article v-for="r in routes" class="panel">
          <strong>{{ r.model }}</strong>
          <p>{{ r.provider }} · Input {{ cost(r.input) }} · Output {{ cost(r.output) }}</p>
          <button @click="route = { ...r }">Edit</button
          ><button class="danger" @click="run(() => api('/api/routes', { model: r.model, remove: true }))">
            Remove route
          </button>
        </article>
      </section>
    </template>
  </main>
</template>
