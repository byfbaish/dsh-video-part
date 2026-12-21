# dsh-video-part

Native `video_url` input for [DeepSeek Harness](https://dsh.so) — video attachments and `@path` mentions become real `video_url` content parts on the wire. No proxy, no provider settings changes.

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

## 中文说明

一句话：把 DSH 消息里的视频附件与 `@路径` 提及，改写成出线请求里真正的 `video_url` content part，让模型**原生直读视频**——不用代理、不改 provider 配置、不抽帧、不需要 ffmpeg。

**原理**：包装宿主出线 `fetch`（字符串 body 与 `Request` 对象两种形态都拦截），扫描请求体里的两类视频引用——dsh-llm 为上传附件生成的文件句柄文本、编辑器的 `@路径` / `@"路径"` 提及——读原始字节内联为 `data:<mime>;base64,…` 的 `video_url` part；同一路径或同一内容（sha256 摘要）只附一次，重复引用留一条短注记；并向模型注入一条 system 提示「直接看视频，别跑 ffmpeg」。provider 配置一字不改，所以 Magpie 这类会复写配置的网关也能用。

**安装**：见上；装完重启 DSH。

**配置**：全部可选——`enabled`（总开关，默认开；`false` 时出线 fetch 完全不碰）、`maxInlineBytes`（内联上限，默认 128 MiB）、`onlyModels`（只对指定模型生效，默认全部）、`workdir` / `restrictToWorkdir`（相对提及的解析基准与是否限制在工作目录内）、`debug`（记录每次改写决策）。

**验证**：发一条带 `@某个视频.mp4` 的消息。常开日志 `~/.dsh/logs/video-part.log`（0.2.1 起改名，旧名 `video-url.log`；可用 `DSH_VIDEO_PART_LOG_FILE` 覆盖路径）启动时应出现 `apply:` / `installed on outgoing fetch`，出线时出现 `rewritten: media=[…]`；模型应直接描述视频内容、不调用文件工具。端点若返回 `400 unsupported content[].type`，说明该端点不收 `video_url`。

**每会话开关（0.3.0）**：聊天输入区模型选择器旁有一个「视频」开关（槽位 `conversation.input.right`，需宿主 web/桌面 UI），按会话控制本插件改不改写，默认关（与识图开关同口径，按会话开启）、按会话持久化到 `~/.dsh/video-part-toggles.json`（可用 `DSH_VIDEO_PART_STATE_FILE` 覆盖路径），重启后保持。关掉后该会话后续请求原样透传，hook log 记 `session toggle updated: … enabled=false` 与 `skipped by session toggle: session=…`，不出现 `rewritten:`；开回即恢复改写，其他会话不受影响。全局 `enabled: false` 是总开关，优先级高于按钮：按钮显示禁用并提示已全局关闭，请求一律不碰；`onlyModels` 语义不变。**边界**：若该会话所用模型/端点没有视频解析能力，开着开关时端点可能拒收（`400 unsupported content[].type`）或丢弃 `video_url` 段，而原文路径已被替换——默认关正是为此，这类模型不点开关就不受影响。**会话映射**：宿主每个聊天补全都经 `llm/stream` waterfall 并携带 `options.sessionId`；宿主侧用 `AsyncLocalStorage` 把该步（含异步迭代的每一步——pi-ai 是在消费返回流时才发 HTTP 请求）包进会话作用域，全局 fetch 包装器再从当前作用域取出会话 id；没有会话上下文的调用同样按默认关处理。

**边界**：仅支持 OpenAI Chat Completions 线格式；Messages API 里嵌套的 `tool_result` 不递归改写；宿主若把出线改到别处，包装器静默失效（不报错）。

**与 dsh-video-input 的区别**：那个插件是**旁路代读**——模型调工具，视频发给另配的视频端点，拿回文字答案；本插件是**主路原生解码**——视频随消息进入主对话请求，由主模型直接读。两者互补，不冲突。

## Attribution

- Rewrite rules (extension→MIME map, 128 MiB inline cap, user-message-only, direct-watch instruction): logic adapted from [@hgrh6268-lgtm/dsh-native-video](https://github.com/hgrh6268-lgtm/dsh-native-video) (MIT).
- Fetch wrapper install/restore pattern: adapted from [dsh-vision-router](https://github.com/ysr666/dsh-vision-router) `lib/fetch-wrapper-lifecycle.js` (MIT).

## License

MIT — see [LICENSE](./LICENSE).