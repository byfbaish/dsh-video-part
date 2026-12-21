# PLAN — dsh-video-url

进度以本文件为准：完成一项勾一项。推 GitHub 仓库是最后一项，须主人确认后才动。

- [x] 1. 许可证核查：dsh-native-video / dsh-vision-router / @deepseek-ai/dsh 全为 MIT，可开源，借鉴处须在 Attribution 留名
- [x] 2. 仓库初始化（`the initial local repo`，main 分支）＋ fetch 包装骨架
- [x] 3. 从 GitHub 取 dsh-native-video 源码，提取句柄文法（`[File … sha256:…]`）、SHA-256 校验、cwd 解析、去重、system 提示规则
- [x] 4. 双形态改写实现（文件句柄＋@提及）＋ 冒烟测试通过（2.66MB 真视频，去重生效）
- [x] 5. 豆包评审（W159，DeepSeek V4.1 Flash）：18 条发现。处置——已修 14 条：Config 改 Standard Schema（cordis 4.2 只认此形态）、句柄正则收尾放宽（对照宿主 dsh-llm fileHandleText 实文验证：路径后还有解释性后缀）、`ctx.on('dispose')`→`ctx.effect`、fetch 包装照搬 vision-router 完整生命周期（WeakMap＋live descriptor＋属性比对）、去重改 realpath 键且先查后读、单次读取同缓冲校验、无视频不注提示、提示并入首条 system、mention 左边界＋迭代截尾、配置逐键校验、ctx.logger、空内容防护、非视频句柄不计 unmatched。文档化 3 条：tool_result 嵌套不递归（只支持 OpenAI chat 形状）、body 仅字符串、绝对路径提及默认放行（新增 `restrictToWorkdir` 可收紧）。冒烟测试升级为 10 项断言（含宿主原样句柄文本、括号尾缀、去重、提示合并、超限拒绝、零副作用），全过。
- [ ] 6. 实机验证：装进 desktop profile → 真发一条带视频的消息 → 核 Magpie 透传 `video_url`、模型直读不找 ffmpeg（宿主日志为证）
- [ ] 7. README 补中文说明（可选，视开源需要）
- [ ] 8. 推 GitHub：仓库名与可见性由主人拍板后才 push

## 已知风险（开源前须向用户说明的）

1. 包装器假设宿主 LLM 出线走 `globalThis.fetch`；宿主若改道则静默失效（不报错）。
2. base64 内联使请求体涨 ~33%，端点 body 上限小的会拒大视频。
3. 每次含 `"messages"` 的请求体多一次 JSON parse。