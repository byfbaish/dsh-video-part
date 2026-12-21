# dsh-video-part

[English](./README.md) | **简体中文**

为 [DeepSeek Harness](https://dsh.so) 提供原生 `video_url` 输入——把视频附件和 `@路径` 提及，改写成出线请求里真正的 `video_url` content part。不用代理，不改 provider 配置。

> **范围声明：本插件不提供视频解析能力。** 前提是模型/端点自身有读视频的能力；本插件只解决 **DSH 发出的请求不带 `video_url` part** 的问题——视频附件或 `@路径` 提及原本只以路径/文件句柄的形式到达模型，模型于是计划去跑 ffmpeg 抽帧，而不是直接看。它不替你解码、转写或理解视频；模型没有视频能力时，请不要打开该会话的开关（默认就是关的）。

## 要解决的问题

两个卡点让本地模型没法原生看视频：

1. **提示词模型里没有视频槽位。** DSH 的 `PromptContentPart` 只有 `text` / `image` / `file`。视频附件以文件句柄或文本里的 `@路径` 提及到达模型，模型就会计划「跑 ffmpeg、看抽出来的帧」——比原生视频输入更费 token、准确率也更差。
2. **代理插件那条路没有位置。** `dsh-native-video`（MIT）用回环代理解决，要求 provider 的 Base URL 指向它。Magpie 这类网关会主动管理 provider 设置、覆盖手工修改，代理永远插不进链路。

## 本插件怎么工作

它包装宿主的**出线 `fetch`**（与 [dsh-vision-router](https://github.com/ysr666/dsh-vision-router) 的 `lib/fetch-wrapper-lifecycle.js` 相同的 `defineProperty` 组合方式，MIT），把请求体里的视频引用改写成真正的 `video_url` part：

- 识别**两种**引用形态：`dsh-llm` 为上传附件生成的文件句柄文本（读之前核对字节数与声明一致，读完在 inline 前校验 SHA-256），以及编辑器的 `@路径` / `@"路径"` 提及；
- 读原始字节，以 `data:<mime>;base64,…` 内联进 `video_url` part——不转码、不抽帧；
- 相对提及按请求声明的当前工作目录解析；
- 按路径和内容摘要双键去重：同一个文件（相同路径或相同字节）只附一次，重复引用只留一条短注记；
- 改写用户消息**和**工具消息；提及只改写用户消息；
- 注入一条 system 提示，让模型直接看视频、别跑 ffmpeg（并入第一条已有的 system 消息；没有 system 消息时才新起一行）。

provider 配置一字不改，所以任何透传 `video_url` 的网关（已在 Magpie 上验证）都能用。

## 安装

```
dsh plugin add github:byfbaish/dsh-video-part
```

或者把本文件夹拷进 profile 的 `node_modules`，让包里的 `cordis.patch.yml` 注册模块行。装完重启 DSH。

## 配置

全部可选（默认值如下）：

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关。`false` 时出线 fetch 完全不碰——不改写、不注提示。 |
| `maxInlineBytes` | `134217728`（128 MiB） | 超过此大小的视频保持文本形式，不内联。 |
| `onlyModels` | `[]` | 空 = 所有请求都改写；非空 = 只改写 `model` 匹配的请求。 |
| `workdir` | `process.cwd()` | 相对 `@路径` 提及的解析基准目录。 |
| `restrictToWorkdir` | `false` | 为 true 时拒绝工作目录子树之外的提及。 |
| `debug` | `false` | 记录每次改写决策。 |

## 每会话开关（0.3.0）

聊天输入区模型选择器旁有一个紧凑的「视频」开关（槽位 `conversation.input.right`），按会话控制本插件改不改写，其他会话互不影响；需要宿主 web/桌面 UI（通过 `dsh.client.platform: "web"` 声明）。

- **默认关**：每个会话默认不开启，视频内联与识图开关同口径、按会话开启。未知会话、没有会话上下文的调用也按关处理。
- 点一下把当前会话关掉：该会话后续请求原样透传。hook log 记 `skipped by session toggle: session=<id>`，不出现 `rewritten:` 行。再点一下恢复改写。
- 状态按会话持久化在 `~/.dsh/video-part-toggles.json`（可用 `DSH_VIDEO_PART_STATE_FILE` 覆盖路径），重启后保持。
- 全局 `enabled: false` 优先级高于按钮：按钮显示为禁用并提示已全局关闭，请求一律不碰，不看每会话状态。
- `onlyModels` 语义不变（在会话开关检查之后应用）。
- **请求怎么映射到会话：** DSH 每个聊天补全都经 `llm/stream` waterfall 并携带 `options.sessionId`。宿主插件用 `AsyncLocalStorage` 进入该会话作用域，并在每个异步迭代步里保持它（pi-ai 是在消费返回流时才发 HTTP 请求）。全局 fetch 包装器从该作用域取出当前会话 id。没有会话上下文（上面日志里的 `non-session`）的调用同样按默认关处理。

## 验证

发一条带 `@某个视频.mp4` 的消息。本插件常开日志在 `~/.dsh/logs/video-part.log`（与 `debug` 无关；可用 `DSH_VIDEO_PART_LOG_FILE` 覆盖路径）：启动时应出现 `apply:` / `installed on outgoing fetch`，出线时出现 `rewritten: media=[…]`；出线请求体里必须有 `video_url` part；模型应直接描述视频内容、不调用 ffmpeg。端点返回 `400 unsupported content[].type` 说明该端点不收 `video_url`。

验证每会话开关：把「视频」开关关掉，在同一会话再发一条带视频的消息，hook log 应出现 `session toggle updated: ... enabled=false`，随后是 `skipped by session toggle: session=…`（没有 `rewritten:` 行）；同时另一个会话的请求仍应出现 `rewritten: media=[…]`。

## 边界与风险（如实清单）

- 包装器假设宿主的 LLM 出线走 `globalThis.fetch`。当前运行期家族确实如此（dsh-vision-router 依赖同一表面），但未来宿主若把出线改到别处，包装器会静默失效（不报错）。
- base64 内联让请求体增大约 33%；请求体上限小的端点可能拒收大视频。调 `maxInlineBytes`。
- 每个含 `"messages"` 的请求体会被 JSON 解析一次；成本是每次出线一次解析。
- 只支持 OpenAI Chat Completions 线格式。Messages API 里嵌套在 `tool_result.content` 数组里的工具结果不改写（工具结果里的视频句柄会漏掉）。当前桌面 profile 的主路径（pi-ai openai-completions）已覆盖。
- 字符串 body 与 `Request` 对象两种形态都拦截（Request 路径 clone、改写、重建 Request；不可 clone 或读不出 body 的原样放行）。
- 绝对路径的 `@` 提及按原样读取（可以指向盘上任意位置）。设 `restrictToWorkdir: true` 可拒绝工作目录子树之外的提及。
- **没有视频能力的模型/端点**：开着每会话开关时，读不了 `video_url` 的端点可能拒收请求（`400 unsupported content[].type`），或丢掉视频段而原文路径已被替换；每会话开关默认关，所以这类模型不点开关就不受影响；`onlyModels` 是另一道保险。

## 与 dsh-video-input 的区别

`dsh-video-input` 是**旁路代读**——模型调工具，视频发给另配的视频端点，拿回文字答案；本插件是**主路原生解码**——视频随消息进入主对话请求，由主模型直接读。两者互补，不冲突。

## 致谢

- 改写规则（扩展名→MIME 表、128 MiB 内联上限、只改写用户消息、直读提示）：逻辑改编自 [@hgrh6268-lgtm/dsh-native-video](https://github.com/hgrh6268-lgtm/dsh-native-video)（MIT）。
- fetch 包装的安装/恢复模式：改编自 [dsh-vision-router](https://github.com/ysr666/dsh-vision-router) `lib/fetch-wrapper-lifecycle.js`（MIT）。

## 许可

MIT——见 [LICENSE](./LICENSE)。
