# Configuration

All settings are environment variables (exposed as unRAID template variables).
No secrets are stored; the app only needs outbound URLs to three local services.

## Service URLs

| Variable | Default | Description |
|---|---|---|
| `OLLAMA_URL` | _(empty)_ | Base URL of Ollama, e.g. `http://<host>:11434` |
| `WHISPER_URL` | _(empty)_ | Base URL of the Wyoming Whisper STT service, e.g. `http://<host>:10300` |
| `PIPER_URL` | _(empty)_ | Base URL of the Wyoming Piper TTS service, e.g. `http://<host>:10200` |
| `SEARXNG_URL` | _(empty)_ | Optional SearXNG base URL, e.g. `http://<host>:8181`. When set, Phase 0 (creating a new game) automatically searches the web for rules, FAQ and common problems. When empty, the model works from its own knowledge and any rules you paste. No API key is used. |

`<host>` is the unRAID host that runs the services (its LAN address or an
alias the container can reach). The services are on the host, not inside this
container, so the container needs network reachability to them.

## Model and voice

| Variable | Default | Description |
|---|---|---|
| `OLLAMA_MODEL_RULES` | `llama3.1:8b` | Ollama model for rule creation and the **Probespiel**. Pull the model on the Ollama host first; a larger model can give more detailed steps. |
| `OLLAMA_MODEL_PLAY` | `llama3.2:3b` | Ollama model for live **Fragen** while playing. Pull the model on the Ollama host first; a small, fast model keeps answers quick. |
| `OLLAMA_NUM_CTX_RULES` | `32768` | Context length (`options.num_ctx`) for Phase 0 rule synthesis. Ollama's default is 8192, far too small for a full rulebook. Larger values need more free VRAM/RAM; lower this if the model fails to load. |
| `OLLAMA_NUM_CTX_PROBE` | `32768` | Context length for Probespiel generation. Keep it identical to `OLLAMA_NUM_CTX_RULES` so the model stays loaded with one context size; a different size forces a reload. |
| `OLLAMA_NUM_CTX_PLAY` | `16384` | Context length for live Q&A while playing. 16k gives the small model room for the rules plus a longer game conversation. |
| `OLLAMA_KEEP_ALIVE` | `30m` | How long Ollama keeps the model loaded after a chat call. Ollama's
  default (5 min) unloads models, and the next question then pays a full
  model load. Keep this at 30m or more, or `infinity` on an idle host. |
| `PIPER_VOICE` | `de_DE-thorsten-high` | Piper voice name. |
| `STT_LANGUAGE` | `de` | Language hint for speech-to-text (ISO code). |

The defaults above are the published image and unRAID template values.
An older container created before these variables existed may still use the
application defaults `qwen3.8:27b`, `granite4.2:3b` and context `98304`.
Set the variables explicitly when re-applying the template.

## Container

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8766` | HTTP port the app listens on. |
| `PUID` / `PGID` | `99` / `100` | UID/GID the app drops to via `setpriv`. |
| `TZ` | `Europe/Berlin` | Timezone. |

## Game library

The bind-mount `DATA_DIR` (default `/data`) holds one directory per game:

```
/data/<slug>/
├── meta.json      name, slug, probe (bool), players (1-10), phase, timestamps
├── rules.md       Phase 0 output: the rulebook (rules + FAQ + common problems)
├── probe-sources.json separate, best-effort list of concrete example-round
  sources (title + url + Fundstelle + snippet); collected apart from rule
  sources, NOT fed into rulebook synthesis, passed to Probespiel as
  reference only; `rules.md` always wins on any conflict
├── probe.json     cached Probespiel steps, each with a Pflicht/Optional flag
  (Pflicht only for steps legally required to play a valid round; everything
  optional or tactical is Optional)
└── audio/         cached narration: probe-0.wav, probe-1.wav, ...
```

- `GET /api/games` lists the games (slug, name, probe, players, phase, word
  count, status). Legacy flat rulebooks at `/data/rules/<slug>.md` are still
  listed and served (read path).
- `POST /api/games { name, probe, players, source?, overwrite? }` starts a Phase
  0 job. It optionally searches the web, synthesizes `rules.md`, and when
  `probe` is true also creates `probe.json` and the cached step audio. There is
  no generation timeout; use the cancel endpoint instead.
- `GET /api/games/:slug/status` reports `running | done | error | cancelled`,
  the job `kind` (`rules` or `probe`), plus progress, message and error.
- `POST /api/games/:slug/cancel` aborts the active job (rules or probe).
- `POST /api/games/:slug/probe` creates or refreshes only the Probespiel for an
  existing game, using the stored `rules.md`. The rulebook and `createdAt` are
  left untouched.
- `GET /api/games/:slug/rules` returns `rules.md` verbatim. Q&A uses a matching
  excerpt of it, while Probespiel generation receives the whole rulebook.
- `GET /api/audio/probe/:slug/:index` serves a cached step narration.
- If a game is not in the library, the UI offers a paste/upload fallback that
  applies for the current session only.

Probespiel generation has no fixed step count: the model decides how many
steps the game needs. One schema-constrained call produces the steps, a second
call checks which phases are missing, and further calls add only those phases.
All calls use `OLLAMA_MODEL_RULES` and the same `OLLAMA_NUM_CTX_PROBE` size, so
the model is not reloaded with a different context. These defaults use common
Ollama library models; any chat-capable German model can be configured.

Rulebook size is flexible. The agent is told that correctness beats volume:
no filler, no duplicated explanations, no invented rules, exact names and
numbers from the sources, what actually decides the game first. The only hard
constraint is that the loaded rulebook plus the Q&A fits the model context;
the UI shows the word count so the budget is visible.