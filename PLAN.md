# PLAN — dsh-video-part

进度以本文件为准：完成一项勾一项。推 GitHub 仓库是最后一项，须主人确认后才动。

- [x] 1. 许可证核查：dsh-native-video / dsh-vision-router / @deepseek-ai/dsh 全为 MIT，可开源，借鉴处须在 Attribution 留名
- [x] 2. 仓库初始化（本地目录，main 分支）＋ fetch 包装骨架
- [x] 3. 从 GitHub 取 dsh-native-video 源码，提取句柄文法（`[File … sha256:…]`）、SHA-256 校验、cwd 解析、去重、system 提示规则
- [x] 4. 双形态改写实现（文件句柄＋@提及）＋ 冒烟测试通过（2.66MB 真视频，去重生效）
- [x] 5. 豆包评审（W159，DeepSeek V4.1 Flash）：18 条发现。处置——已修 14 条：Config 改 Standard Schema（cordis 4.2 只认此形态）、句柄正则收尾放宽（对照宿主 dsh-llm fileHandleText 实文验证：路径后还有解释性后缀）、`ctx.on('dispose')`→`ctx.effect`、fetch 包装照搬 vision-router 完整生命周期（WeakMap＋live descriptor＋属性比对）、去重改 realpath 键且先查后读、单次读取同缓冲校验、无视频不注提示、提示并入首条 system、mention 左边界＋迭代截尾、配置逐键校验、ctx.logger、空内容防护、非视频句柄不计 unmatched。文档化 3 条：tool_result 嵌套不递归（只支持 OpenAI chat 形状）、body 仅字符串、绝对路径提及默认放行（新增 `restrictToWorkdir` 可收紧）。冒烟测试升级为 10 项断言（含宿主原样句柄文本、括号尾缀、去重、提示合并、超限拒绝、零副作用），全过。
- [x] 5b. 豆包复评第二轮（W160）：核销第一轮 14 修（12 到位、2 修漏），新开 N1–N9；九条全修于 `e0e7f80`，冒烟升级 17 项全过
- [x] 5c. 豆包终评第三轮（W162）：N1–N9 逐条核销 9/9 修到位、无阻塞项，结论「**可实机**」；另留三条不阻塞小提示（盘符根双分隔符、首条 system content 非字符串、摘要 8 位碰撞——均实机后再议）
- [x] 6. 实机验证（**已过**，2026-12-21 14:0x）：
  - 0.1.0 装进 profile 后 W163 实机判据未过（管家跟班只拿到路径、用 PyAV 抽帧）；
  - 0.1.1 加常开 hook log（`~/.dsh/logs/video-url.log`）定位根因：宿主 pi-ai 出线是 `fetch(Request)`、`init.body` 为 undefined（hook log 实证 `bodyType=undefined`），只改字符串 body 的分支被静默跳过——即评审第 17 条文档化局限实锤为主路；
  - 0.1.2 增加 Request 对象分支（clone→改写→重建 Request，保留 signal），冒烟 18 项全过；重启后 hook log 已见 `form=request` 记录；
  - **W166 实机重测通过**：管家跟班自述 **A——直接收到视频内容**（10 张带时间戳画面帧 0.3s–9.8s 原生到达），本轮未调任何抽帧工具；对照 W163/W165（Request 修复前均为 B：只拿路径＋PyAV 抽帧），A/B 之差恰隔离出 0.1.2 Request 分支这一修复。hook log 同步实证真机出线 `form=request` 被改写并附 `media=[xixi_seg1_00001_.mp4, 2659992B, video/mp4]`。端到端链路（@视频 → video_url → 端点视觉管线 → 模型直读）打通。
- [x] 7. README 补中文说明：已加「中文说明」章节（2026-12-21）
- [x] 7b. 改名与脱敏（2026-12-21，0.2.0）：主人拍板仓库名 `dsh-video-part`、**public**。包名/模块 id/目录/profile 依赖同步改名；脱敏自查——全仓无私人姓名，私人盘符路径仅本文件一处（已泛化），smoke-test 的 `127.0.0.1:3425` 为示例端点；`.gitignore` 修复缺换行并把 3 个 .tgz 移出 git 跟踪
- [x] 8. 豆包顾问发版前终检（W169，HEAD `d85b8b1`）：结论「修后再推」，三条阻塞——①git 历史里残留私人盘符路径（旧名 dsh-video-url 的本地仓路径）与三个旧 tarball blob（脱敏只做了 HEAD）②旧名残留（LICENSE 署名行、src 的 export name / vendor / logger / effect / 日志 slug）③README 三处措辞与实现不符（SHA-256 校验时点、hint 是并入非前插、去重＝路径键＋内容摘要双键）
- [x] 8a. 0.2.1 修复（2026-12-21）：新增 `enabled` 总开关（主人要求，仿 vision-router 开关语义；`false` 时完全不装包装器，冒烟新增 J 组 2 断言）；身份字符串统一为 `video-part`（export name / vendor / ctx.logger / effect 标签 / 错误文案 / 日志文件改名 `video-part.log`）；README 三处措辞修正；LICENSE 署名行改 `dsh-video-part contributors`
- [x] 8b. 交管家 push：先重写历史脱敏（历史里旧路径＋旧 tarball blob；团队规矩＝扫描脚本＋pre-commit 钩子只拦新增）→ README `github:<you>` 占位换真实 owner → 推 public 仓 `dsh-video-part`
- [x] 9. 0.3.0 每会话视频开关（分支 `feat/ui-toggle` → 已 cherry-pick 合入 main，正式版 `e339d6a`）：
  - 宿主侧：`src/toggle-store.js`（每会话开关持久化，默认 `~/.dsh/video-part-toggles.json`，`DSH_VIDEO_PART_STATE_FILE` 可覆盖）、`src/session-scope.js`（`llm/stream` waterfall 的 `options.sessionId`＋`AsyncLocalStorage`，异步迭代逐步绑定作用域）、`src/toggle-remote.js`（宿主 Typert Remote `videoPartToggle` view/set）、`src/index.js`（fetch 顶部按会话跳过并记 `skipped by session toggle`；全局 `enabled:false` 仍注册 Remote 供 UI 显示禁用但不装 fetch 包装器）
  - 客户端：`src/client.js`（模型选择器旁 `conversation.input.right`「视频」开关，`dsh-video-part` 样式与中英文提示）；`package.json` 增 `./client` 导出与 `dsh.client`
  - 语义：默认**关**（0.3.0-beta.2 起，与识图开关同口径，按会话 opt-in；beta.0/1 时为默认开）、按会话持久化、其他会话隔离、`onlyModels` 不变；全局 `enabled:false` 压过按钮
  - 测试：`scripts/smoke-test.mjs` 增 K 组 18 条会话态断言，合计 39 PASS / 0 FAIL；真实宿主 web + mock OpenAI 端到端验证（按钮位置、关→透传、开→改写、第二会话不受影响、重启持久化、全局关闭按钮失效）通过
  - 已验收合并：管家本地 cherry-pick 208b73c / 8e553c3 / 8724485 → main，升版 0.3.0（`e339d6a`）已推 origin/main；`feat/ui-toggle` 保留本地未推

## 已知风险（开源前须向用户说明的）

1. 包装器假设宿主 LLM 出线走 `globalThis.fetch`；宿主若改道则静默失效（不报错）。（12-21 实证：现版宿主确实走 `globalThis.fetch`，且为 Request 形态，0.1.2 起两形态均拦截。）
2. base64 内联使请求体涨 ~33%，端点 body 上限小的会拒大视频。
3. 每次含 `"messages"` 的请求体多一次 JSON parse。
4. **no-vision 端点＋会话开关 on**：端点读不了 `video_url` 时（如 basalt 未带 vision 启动：`this server was started without image input (--vision), so it cannot read videos`），视频段被拒或被丢，而 system 提示仍注入；同会话关掉开关即原样透传（路径保留、可退回抽帧工具）。0.3.0 默认关正是为此——无视频能力模型不受干扰。（12-21 实测：vision=off 下模型自述 C、basalt 日志 27 条同报错；对照组 W166/W168 为 A。）