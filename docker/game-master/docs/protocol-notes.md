# Protocol notes

Verified implementation details for the three local services. Publishable facts
only; no local addresses.

## Wyoming wire format (Whisper 10300, Piper 10200)

Wyoming is **raw TCP + JSONL + raw PCM payloads** (not HTTP). Each event is:

1. One JSON **header** line ending in `\n`: `{"type": "...", "version": "1"}`
   plus optionally `data_length` and `payload_length`.
2. If `data_length` is present: that many bytes of a JSON `data` object.
3. If `payload_length` is present: that many bytes of **raw binary on the
   socket**.

The payload is **not** encoded into the JSON. A payload sent without a
`payload_length` in the header makes the server read the binary as the next JSON
line and disconnect (this was the single biggest integration bug, fixed by
setting `payload_length`).

### STT (Whisper) - `transcribe`

```
-> {"type":"transcribe","version":"1","data_length":N} {"language":"de"}
-> {"type":"audio-start","version":"1","data_length":N} {"rate":16000,"width":2,"channels":1}
-> {"type":"audio-chunk","version":"1","data_length":N,"payload_length":M} {"rate":16000,"width":2,"channels":1} <PCM16 LE 16 kHz mono>  (repeat)
-> {"type":"audio-stop","version":"1"}
<- {"type":"transcript","version":"1","data_length":N} {"text":"..."}
```

- **Both** `audio-start` and every `audio-chunk` MUST carry `rate`, `width`,
  `channels` in `data`. Whisper's `AudioChunk.from_event` reads
  `event.data["rate"]` for each chunk; a chunk without `data` crashes the
  server with `KeyError: 'rate'` and the connection is dropped (verified: the
  transcribe connection died instantly until the chunks carried `data`).
- An `audio-chunk` therefore has **both** `data_length` and `payload_length` in
  its header: the `data` object first, then the raw PCM bytes.
- Whisper here reports `supports_transcript_streaming: false` and
  `requires_external_vad: true`: there are **no partial transcripts** and no
  server-side endpointing, so the browser does endpointing (~500-700 ms of
  silence after speech, capped at ~15 s).
- Chunk audio into ~64 KiB `audio-chunk` events.

### TTS (Piper) - `synthesize`

```
-> {"type":"synthesize","version":"1","data_length":N} {"text":"...","voice":{"name":"de_DE-thorsten-high"}}
<- {"type":"audio-start","version":"1","data_length":N} {"rate":22050}
<- {"type":"audio-chunk","version":"1","payload_length":M} <PCM16 LE>  (repeat)
<- {"type":"audio-stop","version":"1"}
```

- Sample rate comes from `audio-start` (`rate`), not a fixed constant.
- The app wraps the PCM in a WAV header and returns `audio/wav` with an
  `X-Rate` header.
- The browser calls this **once per sentence** (sentence-queued playback) to
  keep time-to-first-audio low.

## Ollama (11434)

- Chat via `POST /api/chat` with `stream: true` and **`"think": false`**.
  Thinking models emit a long reasoning block without `think:false`, which
  makes the answer slow.
- Default models are `llama3.1:8b` (rules/probe) and `llama3.2:3b` (live
  questions). Any model that supports `/api/chat` works.
- **phonon:** the test host's `qwen3.8:27b` does **not** support Ollama's built-in speech
  output (`/api/chat` with a TTS voice -> 400 `"phonon:40m-de" does not support
  chat`; `/api/generate` likewise). So TTS is handled by Piper, not Ollama.

## Speed design (why it feels responsive)

- `think:false` removes the reasoning block from every answer.
- Streaming the answer and speaking per sentence (not per full answer) keeps
  time-to-first-audio low.
- Probespiel precomputes all steps in one call; advancing steps is purely local.

## v2 fallback: RAG (not in v1)

If a rulebook plus the Q&A no longer fits the model context, the plan is
app-side RAG (no new infrastructure): chunk the rulebook at load time, embed the
chunks with Ollama `/api/embed` (e.g. `nomic-embed-text`), store them in a JSON
file, and retrieve the top-k chunks by cosine similarity per question. This only
activates when the inlined rulebook would overflow the context.