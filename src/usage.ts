import { StringDecoder } from 'node:string_decoder'

// Inspect a bounded copy. Forward the original bytes, including fragmented SSE events.
export class Meter {
  input: number | null = null
  output: number | null = null
  total: number | null = null
  cached: number | null = null
  reasoning: number | null = null
  seconds: number | null = null
  private decoder = new StringDecoder()
  private pending = ''
  private overflow = false

  constructor(private stream: boolean) {}
  write(chunk: Buffer) {
    const parts = this.stream ? this.decoder.write(chunk).split(/\n/) : [this.decoder.write(chunk)]
    parts.forEach((part, i) => {
      if (i) {
        this.consume()
        this.overflow = false
      }
      if (this.pending.length + part.length > 4194304) this.overflow = true
      if (!this.overflow) this.pending += part
    })
  }
  consume() {
    const text = this.pending.trim()
    this.pending = ''
    if (this.overflow || !text || (this.stream && !text.startsWith('data:'))) return
    try {
      const data = JSON.parse(this.stream ? text.slice(5) : text)
      const usage = data?.usage ?? data?.response?.usage ?? data?.message?.usage
      const cached =
        usage?.prompt_tokens_details?.cached_tokens ??
        usage?.input_tokens_details?.cached_tokens ??
        usage?.cache_read_input_tokens
      const reasoning =
        usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens
      if (Number.isSafeInteger(usage?.total_tokens) && usage.total_tokens >= 0) this.total = usage.total_tokens
      if (Number.isSafeInteger(cached) && cached >= 0) this.cached = cached
      if (Number.isSafeInteger(reasoning) && reasoning >= 0) this.reasoning = reasoning
      if (Number.isFinite(usage?.seconds) && usage.seconds >= 0) this.seconds = usage.seconds
      const input = usage?.prompt_tokens ?? usage?.input_tokens
      const output = usage?.completion_tokens ?? usage?.output_tokens
      if (Number.isSafeInteger(input) && input >= 0) this.input = input
      if (Number.isSafeInteger(output) && output >= 0) this.output = output
    } catch {
      /* Heartbeats, [DONE] and non-JSON responses have no usage. */
    }
  }
}
