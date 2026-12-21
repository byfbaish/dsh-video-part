# dsh-video-part

**English** | [简体中文](./README.zh-CN.md)

Native `video_url` input for [DeepSeek Harness](https://dsh.so) — video attachments and `@path` mentions become real `video_url` content parts on the wire. No proxy, no provider settings changes.

> **Scope: this plugin does NOT provide video understanding capability.** The model/endpoint itself must be able to read video. What this plugin solves is that DSH's outgoing request does not carry a `video_url` part (a video attachment or `@path` mention reaches the model only as a path/handle, so it plans to run ffmpeg instead of watching). It does not decode, transcribe, or interpret video for you — on a model without video capability, leave the per-session toggle off.

## The problem

Two blockers stop a local model from watching video natively:

1. **No video slot in the prompt model.** DSH's `PromptContentPart` only has `text` / `image` / `file`. A video attachment reaches the model as a file handle or an `@path` mention in text, so the model plans "run ffmpeg, look at extracted frames" — more tokens, worse accuracy than native video input.
2. **The proxy-plugin route has no slot.** `dsh-native-video` (MIT) solves this with a loopback proxy the provider's Base URL must point at. Gateways like **Magpie** actively manage provider settings and overwrite manual edits, so the proxy never gets a position in the chain.

## How this plugin works

It wraps the **outgoing `fetch`** on the host (the same `defineProperty` composition demonstrated by [dsh-vision-router](https://github.com/ysr666/dsh-vision-router)'s `lib/fetch-wrapper-lifecycle.js`, MIT) and rewrites video references inside the request body into real `video_url` parts:

- recognizes **both** reference forms: the `dsh-llm` file-handle text emitted for uploaded attachments (byte count checked against the declared size before reading; SHA-256 verified after reading, before inlining), and the composer's `@path` / `@"path"` mentions;
- reads the raw bytes and inlines them as `data:<mime>;base64,…` in a `video_url` part — no re-encode, no frame extraction;
- resolves relative mentions against the working directory the request declares;
- deduplicates by path and by content digest: the same file — identical path or identical bytes — is attached once; a repeated reference leaves a short note instead;
- rewrites user **and** tool messages; mentions only in user messages;
- injects one system instruction telling the model to watch the video directly instead of running ffmpeg (merged into the first existing system message; only unshifted as a new line when no system message exists).

Provider configuration is never modified, so any gateway that passes `video_url` through (verified on Magpie) works.

## Install

```
dsh plugin add github:byfbaish/dsh-video-part
```

or copy this folder into your profile's `node_modules` and let the bundle's `cordis.patch.yml` register the module row.

## Configuration

All optional (defaults shown):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch. `false` leaves the outgoing fetch completely untouched — no rewrite, no hint. |
| `maxInlineBytes` | `134217728` (128 MiB) | Videos over this stay as text; they are not inlined. |
| `onlyModels` | `[]` | Empty = rewrite every request. Non-empty = only requests whose `model` matches. |
| `workdir` | `process.cwd()` | Base directory for relative `@path` mentions. |
| `restrictToWorkdir` | `false` | When true, mentions outside the workdir subtree are refused. |
| `debug` | `false` | Log every rewrite decision. |

## Per-session toggle (UI)

Since 0.3.0, a compact **Video** switch sits next to the model selector in the chat composer (`conversation.input.right`) and controls rewriting **per session**; other sessions are independent. It requires the host web/desktop UI (declared via `dsh.client.platform: "web"`).

- **Default: off** for every session — video inlining is opt-in, like the vision toggle. An unknown session, and any call without a session context, also stays off.
- Click to turn the current session off: later requests from that session are forwarded untouched. The hook log records `skipped by session toggle: session=<id>` and no `rewritten:` line. Click again to resume rewriting.
- State persists per session in `~/.dsh/video-part-toggles.json` (override with `DSH_VIDEO_PART_STATE_FILE`) and survives host restarts.
- The global `enabled: false` config wins over the button: the button renders disabled with a "globally disabled" tooltip, and requests are left untouched regardless of per-session state.
- `onlyModels` semantics are unchanged (applied after the per-session check).
- **How the request is mapped to a session:** DSH routes every chat completion through the `llm/stream` waterfall with `options.sessionId`. The host plugin enters that session scope with `AsyncLocalStorage` and keeps it across every async-iterator step (pi-ai issues the HTTP request lazily while the returned stream is consumed). The global fetch wrapper reads the current session id from that scope. Calls without a session context default to off as well.

## Verification

Send a message with `@some/video.mp4`. The plugin keeps an always-on hook log at `~/.dsh/logs/video-part.log` (independent of `debug`; override with `DSH_VIDEO_PART_LOG_FILE`): it must show `apply:` / `installed on outgoing fetch` at startup and a `rewritten: media=[…]` line for the request. On the wire, the request body must contain a `video_url` part; the model should answer about the video without calling ffmpeg. A `400 unsupported content[].type` from the endpoint means the endpoint does not accept `video_url` parts.

To verify the per-session toggle, turn the **Video** switch off, send another message with a video from the same session, and confirm the hook log has `session toggle updated: ... enabled=false` followed by `skipped by session toggle: session=…` (no `rewritten:` line) while a request from another session still shows `rewritten: media=[…]`.

## Limitations / risks (honest list)

- The wrapper assumes the host's LLM egress goes through `globalThis.fetch`. This is true for the current runtime family (dsh-vision-router relies on the same surface), but a future host change could move egress elsewhere — the wrapper then silently does nothing (no crash).
- Base64 inlining grows the request body by ~33%; endpoints with small body limits may reject large videos. Tune `maxInlineBytes`.
- Every request body containing `"messages"` is JSON-parsed once; the cost is one parse per egress call.
- Only the OpenAI Chat Completions wire shape is supported. Tool results nested inside a Messages-API `tool_result.content` array are not rewritten (a video handle inside a tool result would be missed). The current desktop-profile main path (pi-ai openai-completions) is covered.
- String bodies and `Request` objects are intercepted (the Request path clones, rewrites, and rebuilds the Request; a non-cloneable or unreadable body passes through untouched).
- Absolute-path `@` mentions are read as given (they can point anywhere on disk). Set `restrictToWorkdir: true` to refuse mentions outside the working-directory subtree.
- Models/endpoints without video capability: when the per-session toggle is on, an endpoint that cannot read `video_url` parts may reject the request (`400 unsupported content[].type`) or drop the video segment while the original path is gone from the text. The per-session toggle defaults to off, so such models are untouched unless the user opts in; `onlyModels` is an additional guard.

## Difference from dsh-video-input

`dsh-video-input` is a **side-channel reader** — the model calls a tool, the video goes to a separately configured video endpoint, and the text answer comes back. This plugin is **native decoding on the main path** — the video rides along with the message in the main request and is read by the main model itself. They are complementary, not competing.

## Attribution

- Rewrite rules (extension→MIME map, 128 MiB inline cap, user-message-only, direct-watch instruction): logic adapted from [@hgrh6268-lgtm/dsh-native-video](https://github.com/hgrh6268-lgtm/dsh-native-video) (MIT).
- Fetch wrapper install/restore pattern: adapted from [dsh-vision-router](https://github.com/ysr666/dsh-vision-router) `lib/fetch-wrapper-lifecycle.js` (MIT).

## License

MIT — see [LICENSE](./LICENSE).
