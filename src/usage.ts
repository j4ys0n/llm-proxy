import { StringDecoder } from 'node:string_decoder'

// Inspect a bounded copy. Forward the original bytes, including fragmented SSE events.
export class Meter {
  input: number | null = null
  output: number | null = null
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
      const usage = data?.usage ?? data?.response?.usage
      const input = usage?.prompt_tokens ?? usage?.input_tokens
      const output = usage?.completion_tokens ?? usage?.output_tokens
      if (Number.isSafeInteger(input) && input >= 0) this.input = input
      if (Number.isSafeInteger(output) && output >= 0) this.output = output
    } catch {
      /* Heartbeats, [DONE] and non-JSON responses have no usage. */
    }
  }
}
