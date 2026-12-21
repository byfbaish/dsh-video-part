# dsh-video-url

Native `video_url` input for [DeepSeek Harness](https://dsh.so) — video attachments and `@path` mentions become real `video_url` content parts on the wire. No proxy, no provider settings changes.

## The problem

Two blockers stop a local model from watching video natively:

1. **No video slot in the prompt model.** DSH's `PromptContentPart` only has `text` / `image` / `file`. A video attachment reaches the model as a file handle or an `@path` mention in text, so the model plans "run ffmpeg, look at extracted frames" — more tokens, worse accuracy than native video input.
2. **The proxy-plugin route has no slot.** `dsh-native-video` (MIT) solves this with a loopback proxy the provider's Base URL must point at. Gateways like **Magpie** actively manage provider settings and overwrite manual edits, so the proxy never gets a position in the chain.

## How this plugin works

It wraps the **outgoing `fetch`** on the host (the same `defineProperty` composition demonstrated by [dsh-vision-router](https://github.com/ysr666/dsh-vision-router)'s `lib/fetch-wrapper-lifecycle.js`, MIT) and rewrites video references inside the request body into real `video_url` parts:

- recognizes **both** reference forms: the `dsh-llm` file-handle text emitted for uploaded attachments (verified against the declared byte count and SHA-256 prefix before reading), and the composer's `@path` / `@"path"` mentions;
- reads the raw bytes and inlines them as `data:<mime>;base64,…` in a `video_url` part — no re-encode, no frame extraction;
- resolves relative mentions against the working directory the request declares;
- deduplicates: the same file referenced twice is attached once;
- rewrites user **and** tool messages; mentions only in user messages;
- prepends one system instruction telling the model to watch the video directly instead of running ffmpeg.

Provider configuration is never modified, so any gateway that passes `video_url` through (verified on Magpie) works.

## Install

```
dsh plugin add github:<you>/dsh-video-url
```

or copy this folder into your profile's `node_modules` and let the bundle's `cordis.patch.yml` register the module row.

## Configuration

All optional (defaults shown):

| Key | Default | Meaning |
|---|---|---|
| `maxInlineBytes` | `134217728` (128 MiB) | Videos over this stay as text; they are not inlined. |
| `onlyModels` | `[]` | Empty = rewrite every request. Non-empty = only requests whose `model` matches. |
| `workdir` | `process.cwd()` | Base directory for relative `@path` mentions. |
| `restrictToWorkdir` | `false` | When true, mentions outside the workdir subtree are refused. |
| `debug` | `false` | Log every rewrite decision. |

## Verification

Send a message with `@some/video.mp4`. The plugin keeps an always-on hook log at `~/.dsh/logs/video-url.log` (independent of `debug`): it must show `apply:` / `installed on outgoing fetch` at startup and a `rewritten: media=[…]` line for the request. On the wire, the request body must contain a `video_url` part; the model should answer about the video without calling ffmpeg. A `400 unsupported content[].type` from the endpoint means the endpoint does not accept `video_url` parts.

## Limitations / risks (honest list)

- The wrapper assumes the host's LLM egress goes through `globalThis.fetch`. This is true for the current runtime family (dsh-vision-router relies on the same surface), but a future host change could move egress elsewhere — the wrapper then silently does nothing (no crash).
- Base64 inlining grows the request body by ~33%; endpoints with small body limits may reject large videos. Tune `maxInlineBytes`.
- Every request body containing `"messages"` is JSON-parsed once; the cost is one parse per egress call.
- Only the OpenAI Chat Completions wire shape is supported. Tool results nested inside a Messages-API `tool_result.content` array are not rewritten (a video handle inside a tool result would be missed). The current desktop-profile main path (pi-ai openai-completions) is covered.
- String bodies and `Request` objects are intercepted (the Request path clones, rewrites, and rebuilds the Request; a non-cloneable or unreadable body passes through untouched).
- Absolute-path `@` mentions are read as given (they can point anywhere on disk). Set `restrictToWorkdir: true` to refuse mentions outside the working-directory subtree.

## Attribution

- Rewrite rules (extension→MIME map, 128 MiB inline cap, user-message-only, direct-watch instruction): logic adapted from [@hgrh6268-lgtm/dsh-native-video](https://github.com/hgrh6268-lgtm/dsh-native-video) (MIT).
- Fetch wrapper install/restore pattern: adapted from [dsh-vision-router](https://github.com/ysr666/dsh-vision-router) `lib/fetch-wrapper-lifecycle.js` (MIT).

## License

MIT — see [LICENSE](./LICENSE).