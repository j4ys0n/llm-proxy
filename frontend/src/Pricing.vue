<script setup>
import Reprice from './Reprice.vue'
import { computed, ref, watch } from 'vue'

const props = defineProps({
  data: Object,
  providers: Array,
  routes: Array,
  busy: Boolean,
  api: Function,
  run: Function
})
const drafts = ref(new Map())
const custom = ref('')
const added = ref([])
const rows = computed(() => {
  const map = new Map()
  function entry(model) {
    if (!map.has(model))
      map.set(model, { model, inputRate: null, outputRate: null, pending: 0, tokens: 0, requests: 0, unmetered: 0 })
    return map.get(model)
  }
  for (const p of props.providers) if (p.enabled) for (const id of p.models) entry(id).available = true
  for (const r of props.routes) {
    const row = entry(r.model)
    row.routed = true
  }
  for (const r of props.data.history) Object.assign(entry(r.model), r)
  for (const r of props.data.prices) Object.assign(entry(r.model), r)
  for (const id of added.value) entry(id)
  return [...map.values()].sort((a, b) => a.model.localeCompare(b.model))
})
function add() {
  if (!custom.value) return
  if (!rows.value.some((r) => r.model === custom.value)) added.value.push(custom.value)
  const id = custom.value
  custom.value = ''
  requestAnimationFrame(() => document.getElementById('inputRate-' + id)?.focus())
}
const fields = ['inputRate', 'outputRate']
function edit(row, field, value) {
  // Keep partial decimals intact until submit.
  const draft = drafts.value.get(row.model) ?? {
    model: row.model,
    previous: { inputRate: row.inputRate, outputRate: row.outputRate },
    inputRate: String(row.inputRate ?? ''),
    outputRate: String(row.outputRate ?? '')
  }
  draft[field] = value
  if (fields.every((f) => draft[f] === String(row[f] ?? ''))) drafts.value.delete(row.model)
  else drafts.value.set(row.model, draft)
}
const pending = computed(() => rows.value.filter((r) => r.pending && r.inputRate !== null))
const count = computed(() => pending.value.reduce((total, r) => total + r.pending, 0))
const dollars = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 10 })
const amount = (items) => dollars(items.reduce((sum, r) => sum + r.estimate, 0))
const preview = ref(null)
watch(
  () => props.data,
  () => {
    preview.value = null
    drafts.value.clear()
  }
)
function save() {
  props.run(async () => {
    const number = (value) => (value === '' ? null : Number(value))
    const changes = [...drafts.value.values()].map(({ model, previous, inputRate, outputRate }) => ({
      model,
      previous,
      inputRate: number(inputRate),
      outputRate: number(outputRate)
    }))
    if (changes.some((r) => (r.inputRate === null) !== (r.outputRate === null)))
      throw Error('Enter both prices. Use 0 for a free direction or clear both fields to remove pricing.')
    const result = await props.api('/api/pricing/save', { rows: changes })
    drafts.value.clear()
    return (
      result.changes +
      (result.changes === 1 ? ' rate' : ' rates') +
      ' saved for future requests. Existing costs are unchanged.'
    )
  })
}
function backfill() {
  const items = preview.value
  props.run(async () => {
    const result = await props.api('/api/pricing/backfill', {
      rows: items.map(({ model, inputRate, outputRate, pending, tokens, estimate }) => ({
        model,
        inputRate,
        outputRate,
        pending,
        tokens,
        estimate
      }))
    })
    preview.value = null
    return (
      'Filled in ' +
      result.changes +
      (result.changes === 1 ? ' missing cost.' : ' missing costs.') +
      ' Existing prices were preserved.'
    )
  })
}
</script>
<template>
  <div class="panel">
    <h2>USD per million tokens</h2>
    <p>
      Set input and output rates separately. Use 0 for free tokens or clear both fields to remove pricing. Saving
      affects future requests only. Save rates first to preview historical repricing below.
    </p>
    <form class="filters" @submit.prevent="add">
      <input
        v-model.trim="custom"
        aria-label="Model ID"
        placeholder="Enter another model ID"
        maxlength="256"
        required
      />
      <button :disabled="busy">Add model</button>
    </form>
  </div>
  <form @submit.prevent="save" class="panel">
    <div class="bar">
      <strong>{{ rows.length }} models · All keys, all time</strong>
      <button class="primary" :disabled="busy || !drafts.size">Save rates</button>
    </div>
    <div class="scroll">
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th>Input / 1M</th>
            <th>Output / 1M</th>
            <th>Missing cost</th>
            <th>Tokens to price</th>
            <th>Insufficient usage</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.model">
            <td>
              <strong>{{ row.model }}</strong>
              <div v-if="!row.available && !row.routed">{{ row.requests ? 'History only' : 'Not discovered' }}</div>
            </td>
            <td v-for="field in fields" :key="field">
              <input
                type="number"
                min="0"
                max="1000000000"
                step="any"
                inputmode="decimal"
                :id="field + '-' + row.model"
                :aria-label="(field === 'inputRate' ? 'Input' : 'Output') + ' rate for ' + row.model"
                placeholder="Unset"
                :value="drafts.has(row.model) ? drafts.get(row.model)[field] : row[field]"
                @input="edit(row, field, $event.target.value)"
                :disabled="busy"
              />
            </td>
            <td>{{ row.pending.toLocaleString() }}</td>
            <td>{{ row.tokens.toLocaleString() }}</td>
            <td>{{ row.unmetered.toLocaleString() }}</td>
            <td>
              <button
                type="button"
                v-if="row.pending && row.inputRate !== null"
                :disabled="busy || !!drafts.size"
                @click="preview = [row]"
              >
                Backfill
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p>
      Missing cost includes successful requests with token counts and no saved cost. Different rates require separate
      token counts. Embeddings can use input alone. Requests without token counts stay unpriced.
    </p>
    <button type="button" :disabled="busy || !!drafts.size || !count" @click="preview = pending">
      Backfill all eligible ({{ count }})
    </button>
  </form>
  <section v-if="preview" class="panel" role="region" aria-label="Backfill preview">
    <h2>Review backfill · {{ amount(preview) }}</h2>
    <p>
      Apply the saved rates to these requests across all dates and keys. This cannot be undone by changing the rate
      later.
    </p>
    <p v-for="r in preview" :key="r.model">
      <strong>{{ r.model }}</strong> · {{ r.pending }} requests · {{ r.tokens.toLocaleString() }} tokens · Input
      {{ dollars(r.inputRate) }} / 1M · Output {{ dollars(r.outputRate) }} / 1M · {{ amount([r]) }}
    </p>
    <button class="primary" :disabled="busy || !!drafts.size" @click="backfill">Confirm backfill</button>
    <button :disabled="busy" @click="preview = null">Cancel</button>
  </section>
  <Reprice
    v-if="!preview && !drafts.size && data.prices.length"
    :models="rows.filter((r) => r.inputRate !== null)"
    :api="api"
    :busy="busy"
    :run="run"
    :dollars="dollars"
  />
</template>
<style scoped>
.scroll {
  overflow-x: auto;
}
td input[type='number'] {
  width: 10rem;
}
td div {
  color: #526477;
  font-size: 13px;
}
.filters input {
  min-width: 0;
  flex: 1;
}
</style>
