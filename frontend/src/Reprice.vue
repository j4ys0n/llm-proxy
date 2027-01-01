<script setup>
import { computed, ref, watch } from 'vue'
const props = defineProps({ models: Array, busy: Boolean, api: Function, run: Function, dollars: Function })
const selected = ref([])
const start = ref(''),
  end = ref('')
const preview = ref(null),
  error = ref(''),
  loading = ref(false)
const changes = computed(() => preview.value?.rows.reduce((n, r) => n + r.changes, 0) ?? 0)
const totals = computed(() =>
  preview.value?.rows.reduce(
    (sum, r) => ({
      before: sum.before + r.before,
      after: sum.after + r.after,
      requests: sum.requests + r.requests
    }),
    { before: 0, after: 0, requests: 0 }
  )
)
function difference(row) {
  const diff = row.after - row.before
  return (diff < 0 ? '−' : diff > 0 ? '+' : '') + props.dollars(Math.abs(diff))
}
function clear() {
  preview.value = null
  error.value = ''
}
watch([start, end, selected], clear)
function midnight(day, next = false) {
  if (!day) return undefined
  const date = new Date(day + 'T00:00:00')
  if (next) date.setDate(date.getDate() + 1)
  return date.getTime()
}
async function review() {
  clear()
  loading.value = true
  try {
    preview.value = await props.api('/api/pricing/reprice/preview', {
      models: selected.value,
      from: midnight(start.value),
      until: midnight(end.value, true)
    })
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}
function apply() {
  const token = preview.value.token
  props.run(async () => {
    try {
      const result = await props.api('/api/pricing/reprice/confirm', { token })
      return (
        'Repriced ' +
        result.changes.toLocaleString() +
        (result.changes === 1 ? ' historical request.' : ' historical requests.')
      )
    } finally {
      clear()
    }
  })
}
</script>

<template>
  <section class="panel">
    <h2>Reprice historical usage</h2>
    <p>
      Apply saved rates to successful requests that already have a cost, including $0. Missing costs are handled by
      Backfill.
    </p>
    <form @submit.prevent="review">
      <fieldset :disabled="busy || loading">
        <legend>Models with saved rates</legend>
        <button type="button" @click="selected = models.map((r) => r.model)">Select all</button>
        <button type="button" @click="selected = []">Clear selection</button>
        <div class="choices">
          <label v-for="row in models" :key="row.model">
            <input type="checkbox" v-model="selected" :value="row.model" /> {{ row.model }}
          </label>
        </div>
        <div class="grid">
          <label>From<input type="date" v-model="start" :max="end || undefined" /></label>
          <label>Through<input type="date" v-model="end" :min="start || undefined" /></label>
        </div>
        <p>All keys. Dates are inclusive in your local time zone. Leave both blank for all time.</p>
        <button :disabled="!selected.length">{{ loading ? 'Calculating…' : 'Preview repricing' }}</button>
      </fieldset>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <div v-if="preview" role="region" aria-label="Repricing preview" aria-live="polite">
      <h2>{{ changes.toLocaleString() }} of {{ totals.requests.toLocaleString() }} eligible requests would change</h2>
      <p>{{ start || 'Beginning of history' }} through {{ end || 'latest request at preview' }} · All keys</p>
      <div v-if="preview.rows.length" class="scroll">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Input / 1M</th>
              <th>Output / 1M</th>
              <th>Changes</th>
              <th>Current</th>
              <th>New</th>
              <th>Difference</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in preview.rows" :key="r.model">
              <td>{{ r.model }}</td>
              <td>{{ dollars(r.inputRate) }}</td>
              <td>{{ dollars(r.outputRate) }}</td>
              <td>{{ r.changes.toLocaleString() }}</td>
              <td>{{ dollars(r.before) }}</td>
              <td>{{ dollars(r.after) }}</td>
              <td>{{ difference(r) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th colspan="3">Total</th>
              <th>{{ changes.toLocaleString() }}</th>
              <th>{{ dollars(totals.before) }}</th>
              <th>{{ dollars(totals.after) }}</th>
              <th>{{ difference(totals) }}</th>
            </tr>
          </tfoot>
        </table>
      </div>
      <p>
        Requests without enough token data are excluded. Confirming replaces stored rates and costs for the changed
        rows. The original amounts remain in request details.
      </p>
      <button v-if="changes" class="primary" :disabled="busy || loading" @click="apply">Confirm repricing</button>
      <button :disabled="busy || loading" @click="clear">Cancel</button>
    </div>
  </section>
</template>
<style scoped>
fieldset {
  padding: 0;
  border: none;
  margin: 0;
  min-width: 0;
}
legend {
  font-weight: 600;
  padding: 0;
}
.choices {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
  margin: 12px 0;
}
.choices label {
  margin: 4px 0;
}
</style>
