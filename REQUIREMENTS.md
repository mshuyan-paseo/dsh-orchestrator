# DSH 智能调度 — 原始需求档案

- 插件 ID：`dsh-orchestrator`
- 240-O R106 v0.9.14 当前版本（2026-12-25）：修复终审 D1～D7——D1 跨源 API Key / `apiKeyEnv` 绑定 / 导入 / 测试与获取模型入口保护及界面撤下“留空则沿用”；D2 错误正文先对完整有界正文脱敏再截断、读取上限边界不残留密钥片段；D3 共享 Node 规则请求头校验、保存/导入拒绝并指名请求头、旧非法头配置错误不计熔断、同步异常清理定时器；D4 YAML 解析统一关闭默认 stderr 仅输出脱敏类别与行列；D5 逐次尝试实际推理等级持久化并在对账/早到回合恢复还原、旧数据缺失如实标未知；D6 被替换的从未运行升级尝试持久 `replacedBy` 并拒绝 `dsh_followup`、指明新任务；D7 设置说明、`UsageReport.windows` 所有平台口径与当前版本文档更正。版本号、锁文件、`shared/version.ts`、`paseo-plugin.json` 对齐 0.9.14；历史条目原样保留。
- 229-1 接入记录（2026-12-24，派单 229-1 第一批）：经 `scripts/sync-gates.mjs --apply --repos` 精确同步新母版 `shared/private-text-redaction.ts`（SHA-256 `70c3f6ab…`）与 560 条共享向量（原 487 条 + 73 条 d229-*，SHA-256 `dcb110af…`）：U1 固定闭集分隔符保 `, ; : < > ( ) [ ] "`、中文标点与空白，ASCII `. - *` 等非分隔符及右侧紧贴无标点中文随跨度整段遮（隐私 `mustNotContain` 零减、仅按 U2 反转 32 条资源/非法字面量旧反断言）；U2 仅放行结构安全 P2 包坐标；U3/U5 由 AG/AE 后续批次接入，本仓不声明 network；cap 由母版 `maxLength` 完成，marker 计入且不切占位符/P2/键值语法（预算边界可回退使行长略短）；`redactEmails:false` 忽略、邮箱默认遮、回调不调用。已知边界（新旧两版均漏，不属本次引入、本轮不扩改）：`alice%40example.com`、全角 `＠`、`alice(comment)@example.com`、`alice@10.0.0`。 本仓 `server/log-sanitize.ts` 的 `sanitizeLogText` 改为母版 `maxLength=cap+1`（保留旧 cap 可见字符+省略号形状，预算边界安全回退），`server/model-fetcher.ts` 的 `redactSecretFromError` 新增可选 cap 并以母版 `maxLength:240` 截断 HTTP 详情替代手工 `.slice(0,240)`；`tests/path-redaction-vectors.test.ts` 对 d229 显式 options 走母版直测、长前缀验证安全边界/回退并不再要求任意手工 slice 幂等；`tests/fix-215b-sdk-logger-email.test.ts` 更新 U1/U2 期望，SDK 默认 800 边界在占位符被整体回退时允许 ≤800（实测 793/796）且仍以 `…[truncated]` 收尾。版本不变，不改版本号/不发版/不重载。
- 最后更新：`2026-12-25`（派单 240-O / R106：目标版本 v0.9.14，终审 D1～D7 修复与设置/用量/版本文档口径更正，详见 REQ-15；各项先红后绿，D1/D3 含真实无头浏览器用例，历史条目与下方此前更新记录原样保留）。此前更新：`2026-12-24`（派单 228-C：经 `sync-gates --apply --repos` 仅同步 RWS/CHO/DSH 三仓，本仓 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`）与 487 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a494b1f3…`）及共享 `server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`）对齐 228-M 母版；`createSanitizedSdkLogger` 默认 `pathMode:"all"` 隐藏非主目录绝对路径；`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 228-M 强回归（合成 PEM 私钥整块闭合短末行/未闭合截断 + 共享 SDK logger 非主目录路径），`tests/path-redaction-vectors.test.ts` 为 390 字 PEM 公钥保留向量适配真实默认 cap=200；既有测试期望零变更，版本保持 0.9.12，`OVERVIEW.md` Unreleased 同步）。此前更新：`2026-12-24`（派单 224-C：经 `sync-gates --apply --repos` 仅同步本批五仓，本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `728c3557…`）对齐 224-M 正式母版，当前向量计数 475 条；邮箱脱敏默认遮蔽、仅保留三类整域名例外并支持 `emailPlaceholder` 回调，本仓各日志出口对外仍用默认占位符 `[邮箱已隐藏]`；`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 224-M 强回归并补 REQ-11 验收项 14 与两条绑定；既有测试期望零变更，版本保持 0.9.12，`OVERVIEW.md` Unreleased 与 `REQUIREMENTS.md` 变更记录同步）。此前更新：`2026-12-24`（派单 220-B 阶段二：经 `sync-gates --apply` 同步 220-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）、444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）与共享 `server/local-daemon-connection.ts`；五类 220-M 回归先在旧副本取得红基线，同步后定向转绿并补入 REQ-11 绑定；当前状态向量计数 444 条，215/217/218 历史条目数字保持原样；新增 Unreleased/变更记录，默认 SDK logger 仍为真实默认值 800、运行时代码除母版同步外零改动，版本保持 0.9.12）。此前更新：`2026-12-24`（派单 220-B 阶段一：219-Z1-06 口径更正——REQ-11 第 11 条与 `tests/fix-215b-sdk-logger-email.test.ts` 的默认共享 SDK logger 上限由误写「≤200 字」改为真实默认 800 字，新增超长输入与横跨 800 字截断边界的邮箱前缀长度扫描回归，使上限与先脱敏后截断断言真正生效（日志目录负向副本改为先截断后脱敏时用例变红），运行时默认值与代码零改动；并将 REQ-11 第 11/12 条编号验收项移回验收场景列表末尾、218-B 变更记录移回章节标题下（只移动整行不改写内容）；219-Z1-05 按 `HEAD^` 原文恢复 OVERVIEW/REQUIREMENTS 中派单 215-B 历史向量数为当时真实的 292 条，218-B 历史条目保持 353 条（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）；219-Z1-03 同类横扫修复 `dsh-probe-leak-regression` 的 `rmWithRetry`、`managed-provider.invariants` 根夹具与 `verify-ui` 临时目录清理吞错。定向测试全绿、证据 `artifacts/self-check-204/fix-220b/`，版本保持 0.9.12）。此前更新：`2026-12-23`（派单 207-C C 组集中根治 DSH-01..07/X-01：SDK 精确对齐 0.22.4 且底线 `>=0.22.4`；预发布更新命令按候选生成；open 总预算覆盖 SDK 两阶段串行 initialize；升级千问返工硬止损 2 轮；half-open 探针租约回滚与升级准入原 jobId 锁；lean 连接注入共享脱敏限流 SDK logger 与安全停机；DSH-03 上游探针后 discardWarmProbe 边界如实记录。仅推 dev，版本保持 0.9.12 未发版。前次：派单 154-A F-154A-01/02 与 0.22.3 依赖对齐）。
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：托管 DSH 供应商零侵入接入与按会话路由
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；见 OVERVIEW.md「dsh 0.3.0 composition」与 v0.8.1 说明（provider row 托管、按会话 patch overlay、本地回环代理）。
- 原始需求：用户希望在不改自己 `~/.dsh` 配置的前提下，把多个 DeepSeek 兼容供应商托管进 Paseo，每个会话的 HTTP 流量经本地代理以便统计与熔断，且真实 API Key 不落盘、不进子进程环境。
- 验收场景与真实宿主契约：
  1. 真实 dsh ≥0.3.0 下，托管 overlay 以 `@deepseek-ai/dsh-llm-pi-ai/provider` row 插入且最后声明生效，用户自有 adapter 配置不被改写（dsh 0.3.0 组合规则）。
  2. 补丁文件只含占位 `DSH_ORCH_PROXY_KEY`，真实密钥仅存于代理内存路由；磁盘 patch 不含 secret 头。
  3. 派单 100-C DSH-1（audit-98-g2 高价值优化，真实线上案例 `[tokenplan,qwen4-max]`）：畸形模型元组确定性快速失败——`checkManagedModelSelection` 对「`[` 开头 `]` 结尾 + 含逗号 + JSON 非法或解析结果非二元非空字符串数组」返回 malformed；`openSetup` 早于 `ensureInner()` 零进程开销拒绝（0 次内层连接启动）、`session.configure` 转发前统一拦截，报错列出收到的畸形串并指引正确格式 `["供应商","模型"]`；普通模型 ID（不以方括号包裹）与合法元组行为 100% 不变。
  4. 派单 134-C DSH-03（旧宿主兼容精简）+ 派单 143-A DSH08 + 派单 207-C X-01：`registerProvider` / `registerUsageSource` / `notifications` 在声明底线 `>=0.22.4`（当前 `paseo-plugin.json` 与共享母版 `REQUIRED_PASEO` 底线；派单 207-C 由 `>=0.22.2` 抬升；历史 `>=0.22.0`/`>=0.22.2` 仅作沿革不改写）内必然在位（notifications 至迟 0.21.3、usage-sources v0.11.0、registerProvider 为 dsh-managed 核心能力），`index.server.ts` 直调 fail-fast——缺失底线内必有 API 的宿主/替身加载即失败，绝不 `?.`/三元静默降级掩盖契约违规（对齐 antigravity/sw）；全部 server 测试替身忠实提供这三个 API。
  5. 派单 207-C DSH-04（单次 open 端到端预算与 SDK 两阶段串行 initialize 对齐）：真实 `@getpaseo/plugin@0.22.4` 的 `runAcpProvider.connect` 先做一次能力探针 initialize（≤`startupTimeoutMs` 60s），首个真实 `session.open` 再 `discardWarmProbe()` 重新 `AcpRuntime.start` initialize + session（≤60s），两阶段串行；插件默认 open 预算须覆盖 `2 × startupTimeoutMs + 45_000ms` 有界 setup（production 常量 `MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS = 165_000ms`，未显式注入 `openSetupTimeoutMs` 时按解析后的 `startupTimeoutMs` 同步缩放；上一代 close 等待 ≤30s 与 proxy/patch 激活含在 45s allowance 内）。每阶段都接近单阶段预算、总时长超过旧单阶段预算的注入计时回归必须成功 ready；显式注入小预算仍须在预算到达时只结算一次 `failed`、有界 auto-close/清理并吞掉晚到终态；共享 base connect 始终保留自身完整 SDK `startupTimeoutMs`，绝不缩成发起者 open 的剩余预算（C2 回归保持）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/dsh-patch.test.ts` :: `buildManagedSessionPatchOverlay keeps headers in memory routes but strips them from the patch file on disk`
  - `tests/upstream-proxy.test.ts` :: `blocks SSRF`
  - `tests/dsh-patch.test.ts` :: `DSH-1: checkManagedModelSelection rejects malformed tuples`
  - `tests/managed-provider.test.ts` :: `DSH-1: a malformed model tuple fails open and configure fast`
  - `tests/server-entry.test.ts` :: `DSH-03: a server missing registerProvider fails the load instead of silently skipping`
  - `tests/server-entry.test.ts` :: `DSH-03: a server missing registerUsageSource fails the load instead of silently skipping`
  - `tests/server-entry.test.ts` :: `DSH-03 wiring: index.server.ts calls the three baseline APIs directly`
  - `tests/managed-provider-open-budget.test.ts` :: `DSH-04: default open budget covers SDK's two serial initialize phases when each is near its single-phase budget and their sum exceeds the old 60s-equivalent budget`

### REQ-02：额度/限流自动熔断与切源续跑
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「In-session provider and model switching」与 errors.ts 分类口径。
- 原始需求：子任务遇到某供应商额度耗尽或限流时，用户不希望任务直接失败，而是自动切换到可用供应商继续完成，并把结果通知主会话。
- 验收场景与真实宿主契约：
  1. 真实 429/额度错误触发熔断，按优先级切到下一供应商并续跑；半开探针租约防止并发误判。
  2. 非额度任务级错误（上下文超长/内容过滤/DataInspectionFailed/aborted/canceled）不触发切源，如实失败通知。
  3. 派单 120-C DSH-01/DSH-03：纯传输层上游不可达与本地代理 502 统一记录规范 `httpStatus: 502`、`rawCode: "upstream_proxy_error"`、`failureKind: "supplier_unavailable"`（2 分钟短冷却，绝不升级月度配额，彻底消除 `[HTTP 0]`），支持多源池故障转移并在设置页/池状态如实展示「上游网络/网关不可达（短冷却）」、倒计时与 `lastError`；`openProxiedHttpRequest` 建连/CONNECT/TLS 握手使用独立短超时（默认 15s），连接建立后切换为 `requestTimeoutMs`（300s）护航长思考首字节。
  4. 派单 154-A 补修：legacy 模式成功非空目录刷新后按活跃模型清理陈旧熔断器（保留活跃、移除下架；刷新失败/空目录不清理）；`state.json` 必须先加载完成再执行清理，异步写盘失败不得静默跳过持久化。
- 验证级别：`auto`
- 自动化验证：
  - `tests/engine.test.ts` :: `a 429 turn failure trips the source, switches model in place and retries the next supplier`
  - `tests/engine.test.ts` :: `half-open probes are claimed once, report probe_in_flight, and can be reclaimed after lease expiry`
  - `tests/engine.test.ts` :: `DSH-01: upstream_proxy_error 502 ETIMEDOUT short-cools tp1 (no monthly lock) and fails over to tp2`
  - `tests/upstream-proxy.test.ts` :: `transport failures before response headers record canonical 502 supplier_unavailable`
  - `tests/upstream-proxy.test.ts` :: `DSH-03: two-phase connect timeout fails hung CONNECT and TLS handshakes fast without cutting slow first byte`
  - `tests/errors-and-models.test.ts` :: `DSH-01: transport/gateway 5xx failures classify as supplier_unavailable and round-trip [HTTP 502 upstream_proxy_error]`
  - `tests/settings-helpers.test.ts` :: `buildSupplierHint only carries information worth showing`
  - `tests/ui-e2e/verify-ui.mjs` :: `真实 StateStore 熔断态渲染`
  - `tests/server-entry.test.ts` :: `getSnapshot in legacy mode prunes stale breakers after a successful catalog refresh`
  - `tests/server-entry.test.ts` :: `154-A: catalog-refresh prune waits for a delayed state load and never runs against the unloaded empty store`

### REQ-03：主代理委派、返工与池状态工具
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW 工具面与 prompt.ts（dsh_dispatch/dsh_followup/dsh_pool_status）。
- 原始需求：主会话可以把任务委派给 DSH 子代理、对结果验收返工、并随时查看供应商池可用性；并发要有上限、子代理不得再嵌套委派。
- 验收场景与真实宿主契约：
  1. 同一主会话在途任务达上限（6）时新委派被限流；完成通知幂等送达一次。
  2. 拒绝递归委派、跨工作区与越界 cwd。
- 验证级别：`auto`
- 自动化验证：
  - `tests/engine.test.ts` :: `six in-flight jobs are allowed per parent and the seventh is rate limited`
  - `tests/engine.test.ts` :: `completion delivers one idempotent notification and followup reuses the same child`
  - `tests/engine.test.ts` :: `dispatch rejects recursion, cross-workspace requests and out-of-root cwd`

### REQ-04：供应商管理与密钥安全
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；DSH-L1/P4-10 专题（supplier-store、resolveRedactedHeaders）。
- 原始需求：用户能在设置里增删改/测试/排序供应商，密钥单独安全存储，界面与 RPC 只看到脱敏占位；改服务器地址后旧密钥/敏感头绝不发往新地址。
- 验收场景与真实宿主契约：
  1. public view 与 registry 状态对 secret 头恒为 `[REDACTED]`；同 origin 占位回填、跨 origin 拒绝保存。
  2. providers/secrets 两文件原子写入，失败回滚不丢密钥。
  3. 真实浏览器（真实 react + react-dom + 真实 DOM）在忠实 0.22.2 PageLayout 壳体中渲染设置屏与供应商管理：添加供应商保存后重开编辑器，密钥输入框真实 value 恒空、敏感头恒为 `[REDACTED]`、全页零明文；跨 origin 保存被拒错误文案真实渲染可见（像素高度 > 0）；测试连通性/获取可用模型 loading 与结果态、模型勾选/推理档展开/手动添加/上下移排序均为真实点击；`snapshot`/`clear-breaker` 接入真实 `StateStore`（覆盖 `supplier_unavailable` 短冷却/`quota`/`half-open` + `lastError` + 单源/全部清除），并验证 `390×844` 窄屏无水平溢出（派单 120-C DSH-06）。
  4. 派单 137-A O8/S1：`390×844` 手机视口额外覆盖供应商编辑器**展开态**——真实点击打开编辑器、展开模型参数（上下文窗口/最大输出输入框）与推理档 flexWrap 芯片，全部元素真实像素无裁切、document/滚动壳体零横向溢出、真实点击芯片图标状态翻转；verify:ui 收尾为 SW-01 有界模式（每步 5s 超时帽 + SIGKILL 兜底 + `server.closeAllConnections()` + try/catch 故障隔离，顶层 setup 抛错同样清理 server 句柄，不吞主失败、不翻退出码），负载下浏览器意外退出/keep-alive 连接不再使门禁 worker 永久挂起。DOM 替身 VIEW_BASE 对齐真实宿主 react-native-web `view$raw` 的 `minWidth:0/minHeight:0`（0.22.2 web bundle 只读实证），窄屏几何断言不失真。
- 验证级别：`auto`
- 自动化验证：
  - `tests/supplier-header-redaction.test.ts` :: `DSH-L1: getPublicView redacts secret-bearing headers to [REDACTED] and keeps non-secret values`
  - `tests/supplier-header-redaction.test.ts` :: `P4-10: cross-origin save with placeholders is rejected, names the headers, and persists nothing`
  - `tests/ui-e2e/verify-ui.mjs` :: `重开编辑器：密钥输入框真实 value 恒空`
  - `tests/ui-e2e/verify-ui.mjs` :: `跨 origin 修改 baseURL 保存被拒`
  - `tests/ui-e2e/verify-ui.mjs` :: `同 origin 恢复保存成功`
  - `tests/ui-e2e/verify-ui.mjs` :: `真实点击「测试连通性」`
  - `tests/ui-e2e/verify-ui.mjs` :: `真实点击「获取可用模型」`
  - `tests/ui-e2e/verify-ui.mjs` :: `真实点击模型勾选、推理档展开与勾选、手动添加模型 ID`
  - `tests/ui-e2e/verify-ui.mjs` :: `供应商上下移排序`
  - `tests/ui-e2e/verify-ui.mjs` :: `390×844 移动端窄屏渲染无水平溢出`
  - `tests/ui-e2e/verify-ui.mjs` :: `390×844 供应商编辑器展开态`
  - `tests/teardown-bounded.test.ts` :: `S1-U1: 永不 settle 的 close 被超时帽有界拒绝并触发 SIGKILL 兜底`
  - `tests/teardown-bounded.test.ts` :: `S1-U1b: 默认超时帽为 5s`
  - `tests/teardown-bounded.test.ts` :: `S1-U2: close 抛错故障隔离`
  - `tests/teardown-bounded.test.ts` :: `S1-U4: 收尾诊断经 home 脱敏`
  - `tests/teardown-bounded.test.ts` :: `S1-W1 wiring: verify-ui.mjs 收尾必须为 SW-01 有界模式`

### REQ-05：手动导出/导入 ~/.dsh
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「Manual export to ~/.dsh」与 dsh-sync.ts。
- 原始需求：用户可把托管供应商显式导出到自己的 `~/.dsh`（含凭据 refs），或从本地导入；导出须备份并保留用户自定义块（含 `!!js`）。
- 验收场景与真实宿主契约：
  1. 导出先备份、字节校验、保留无关块、修复陈旧 acp 默认、合并 DSH_ORCH_* refs；中途失败回滚。
- 验证级别：`auto`
- 自动化验证：
  - `tests/dsh-sync.test.ts` :: `exportSuppliersToLocalDsh backs up existing files, preserves !!js blocks, repairs broken - id: acp, and merges .credentials.yaml refs`

### REQ-06：installation 探测与更新检查（不代执行升级）
- 状态：`active`
- 来源：用户原始指令（派单 44-Y / B1-2，2026-12-19）；OVERVIEW v0.9.4。
- 原始需求：在 Paseo 供应商面板如实显示 dsh 是否安装/版本/有无新版；网络失败降级 unknown 不抛错；升级由用户自行执行。
- 验收场景与真实宿主契约：
  1. inspect 探测与 session 同源的 daemon-resolved launch；未解析/ENOENT 报 not_installed。
  2. checkForUpdates 预发布比 next/latest 较新者、稳定比 latest；失败 unknown。
  3. 派单 207-C DSH-02：`available` 通知里的用户升级命令必须由本次命中的 `decision.candidate` 精确生成（`@deepseek-ai/dsh@<candidate>`），保留 `--allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,protobufjs` 与「会打断运行中的 DSH 会话，插件不代为执行」；已装 `0.3.0-rc.4` 且 `latest=0.3.0-rc.4 / next=0.3.0-rc.5` 时必须提示 rc.5（或 `@next`）而非 `@latest`，稳定 `latest` 升级仍指向可安装的稳定候选且不误带 next 预发布。旧版本兼容最低版本提示的 `DSH_UPGRADE_COMMAND` 仍保留 `@latest` 供旧断言使用。
- 验证级别：`auto`
- 渲染面：`host-native`（理由：插件仅提供服务端 installation.inspect 与 checkForUpdates 契约，client/ 零安装状态渲染，显示面由 Paseo 宿主原生供应商面板负责）
- 自动化验证：
  - `tests/dsh-installation.test.ts` :: `dsh-managed registration declares installation inspect/checkForUpdates/URLs and NO update`
  - `tests/dsh-installation.test.ts` :: `checkForUpdates degrades to unknown on registry failure instead of throwing`
  - `tests/dsh-installation.test.ts` :: `DSH-02: prerelease next update notification targets the advertised candidate, not @latest`
  - `tests/dsh-installation.test.ts` :: `DSH-02: stable latest update notification installs the available stable candidate (regression)`

### REQ-07：推理等级选择与托管默认
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「Thinking default」与 dsh 0.3.0 契约；派单 122（R41，2026-12-21）；派单 131-C（R44，2026-12-21）。
- 原始需求：用户可为任务选推理等级；未选时自动用所选模型最高档；非推理模型不转发任何 thought_level。对于不支持关闭思考的常开思考模型（如 `glm-5.4`），默认与全部档位必须持续开启思考且绝不透传 `off` 或 `medium`。供应商明确不支持的档位（如 `qwen4-max` 的 `minimal`，实测 HTTP 400）不得出现在官方档位声明中，显式请求须安全映射为最高已声明档。派单 141 起：以上“省略/auto=最高档”规则只适用于手动新建/原有托管会话；dsh_dispatch / dsh_followup 等调度任务固定 DeepSeek，省略档位默认 `high` 并取最近已声明档，完整口径见 REQ-13。
- 验收场景与真实宿主契约：
  1. dsh 0.3.0 对 `reasoningEfforts:false` 模型不暴露 thought_level，托管 open/reset 不转发/应用 thinking。
  2. 派单 122（R41）：`inferOfficialThinkingProfile("glm-5.4")` 仅声明 `["low", "high", "max"]`；托管思考模型未声明 `"off"` 时，`session.open` 与 `configure`（`target === "thinking"`）将 `"off"` 映射为最低已声明开启档（如 `"low"`），将其他未声明档位（如 `"medium"`）映射为最高已声明档；`buildManagedProvidersPatchObject` 仅当供应商全部模型均为思考模型、存在未声明 `"off"` 模型且所有模型存在公共非 `"off"` 交集时写入 provider 级 `reasoning` 安全默认值（`high`/`low` 优先，绝不误伤非思考模型或不含 `"max"` 的 `qwen4-max`）。
  3. 派单 131-C（R44）：`inferOfficialThinkingProfile("qwen4-max")` 仅声明 `["off", "low", "medium", "high", "xhigh", "max"]`（供应商实测 `minimal` 返回 HTTP 400：level "minimal" not supported, valid levels: low, medium, high），`note` 标明「不支持 minimal」，`defaultSelectedLevels` 保持 `["off", "low", "high", "xhigh"]`；`inferModelDefaults("qwen4-max").reasoningEfforts` 与托管目录 `modelThinkingOptions` 均不暴露 `minimal`；`session.open` / `configure`（`target === "thinking"`）收到显式 `"minimal"` 时经 `SupplierStore.resolveThinkingOptionFor` 安全映射为最高已声明档 `"max"`，绝不向内层连接透传 `"minimal"`；设置界面未展开时 qwen4-max 不渲染 minimal 芯片，点击「显示全部 7 档」后才展开全部全局 7 档。全局 `ALL_THINKING_LEVELS` / `MODEL_THINKING_ORDER` / `THINKING_LEVELS`、`o*` / `gpt-*` 与通用 `^qwen` 的 `minimal` 全部保留不变。
  4. 派单 143-A DSH06（audit-142-z1 §3.3，既有 R51 默认 high 后更突出）：真实 `SupplierStore.buildRawProviderModels()` 明确携带推理能力声明（`reasoningEfforts:false` → `thinkingSupported:false`），区分“声明的空档位”与“外部目录能力未知”。`resolveSchedulingThinkingOption` 对明确不支持推理的候选返回 `null`；dsh_dispatch/dsh_followup 及托管子代理守卫的返回值写 `thinkingOptionId:null, thinkingEnabled:false`，任务记录（`requestedThinkingOptionId` 不落名义 high、运行时只落 `thinkingEnabled:false` 且不写 `thinkingOptionId`）经 StateStore 落盘/重载保持；子代理创建 config 省略 thinkingOptionId，`switchAgentModelInPlace` 对 null 仅切模型、不调用 `setAgentThinkingOption` 且原子路径不携带 thinkingOptionId；快照 `effectiveThinkingOptionId:null, thinkingEnabled:false`。托管 provider 既有“非推理不转发 thinkingOption”保持；推理模型（low/high/max 映射与 high 默认）和能力未知的外部空档位候选保持 R51 旧语义不变。
  5. 派单 143-A DSH07/DSH08：`tests/path-redaction-vectors.test.ts` 的长前缀跨 200/500 字截断用例真实把 cap 传入 `sanitizeLogText(redactHomePath(...), cap)`，断言输出长度 cap+1（cap 字符+省略号）、截断结果幂等、无 mustNotContain 残片，并用显式大 cap 对照完整文案 mustContain；REQ-01 active 验收底线已由派单 207-C 同步为 `>=0.22.4`（原 `>=0.22.2` 仅作沿革）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/audit-143a.test.ts` :: `DSH06: 真实 SupplierStore 仅非推理 DeepSeek 时派发返回值/任务记录/快照均不伪造 high，原子切换不发送 thinking`
  - `tests/audit-143a.test.ts` :: `DSH06: 推理能力未知/已声明的模型保持旧行为——推理模型映射 high/max，未知空档位不误判为不支持`
  - `tests/dsh-030-contract.test.ts` :: `non-thinking managed models expose no thinking tier and never forward/apply a thinking option (D1)`
  - `tests/dsh-030-contract.test.ts` :: `R41: managed thinking model without off (glm-5.4) maps off to lowest active level and undeclared levels to highest in open and configure`
  - `tests/supplier-store.test.ts` :: `R41: buildManagedProvidersPatchObject emits safe provider-level reasoning only for all-thinking suppliers with no-off models and common safe level`
  - `tests/dsh-030-contract.test.ts` :: `R44: qwen4-max excludes minimal from official profile and maps explicit minimal safely to highest declared level`
  - `tests/supplier-store.test.ts` :: `official thinking profiles, DSH reasoningEfforts normalization, and non-reasoning false emission`
  - `tests/ui-e2e/verify-ui.mjs` :: `真实点击模型勾选、推理档展开与勾选、手动添加模型 ID`

### REQ-08：原生用量面板池状态源（默认关闭）
- 状态：`active`
- 来源：用户原始指令（B-DSH-2 用户拍板 2b，默认不启用）；usage-source.ts。
- 原始需求：用量面板可选展示 DSH 池健康（可用/熔断数），默认关闭零拉取；不伪造数值余量/进度条。
- 验收场景与真实宿主契约：
  1. 默认 OFF discover 返回 []；开关动态生效无需重启；`UsageReport.windows` 字段在所有平台（含 Windows）恒为空数组 `[]`——当前供应商接口不提供数值额度窗口，并非 Windows 平台限制，也绝不伪造百分比或进度条。
  2. 派单 143-A DSH03（audit-142-z1 §3.3 建议修复，R51 引入）：用量面板“当前活跃路由”必须报告实际调度模型——经 `SupplierStore.resolveSchedulingModelName()` 复用唯一 `resolveSchedulingModel` + `routingRoles.schedulingModel` 偏好（与引擎调度解析同源），绝不复用手动新会话默认 `resolveEffectiveDefaultModelName()`。旧 `defaultModel=qwen4-max` 且目录同时有 qwen/glm 与 DeepSeek 时报告实际 DeepSeek（含该型号可用/总供应商数），指定可用旧版 DeepSeek 时跟随指定；手动默认值保持不变。有启用供应商但无可用 DeepSeek 时路由文案为“无可用 DeepSeek 调度模型”，无任何启用供应商才是“无启用供应商”。
- 验证级别：`auto`
- 自动化验证：
  - `tests/usage-source.test.ts` :: `B-DSH-2: default OFF discover returns [] and the toggle takes effect dynamically without restart`
  - `tests/usage-source.test.ts` :: `DSH03: 有启用供应商但无可用 DeepSeek 调度模型时路由如实显示未找到，不冒充无启用供应商`
  - `tests/server-entry.test.ts` :: `DSH03: 旧 defaultModel=qwen4-max 时用量面板活跃路由报告实际调度 DeepSeek，指定旧版 DeepSeek 时跟随指定`
  - `tests/ui-e2e/verify-ui.mjs` :: `设置屏真实渲染于 0.22.2 PageLayout 滚动壳体，供应商管理节与空态可见`

### REQ-09：ACP session/load↔resume 桥与临时会话自清理
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「Ephemeral probe and session self-cleanup」与 dsh-launcher.ts。
- 原始需求：Paseo 的 session/load 能在只支持 resume 的 dsh 上重开会话；探针/一次性会话不留垃圾 transcript，且绝不误删持久/重开会话。
- 验收场景与真实宿主契约：
  1. 桥只改名 session/load→session/resume，错误如实透传；Layer A/B 仅删验证过的临时 native ID，不跟随符号链接/junction。
- 验证级别：`auto`
- 自动化验证：
  - `tests/dsh-launcher.test.ts` :: `generated launcher bridges initialize capabilities and session/load→session/resume end-to-end, errors pass through honestly`

### REQ-10：版本探针超时整树终止无孤儿
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-1，2026-12-20）；r1-audit-G2.md。
- 原始需求：dsh --version 挂死时探测超时后不得留下孤儿 node 孙进程占用资源。
- 验收场景与真实宿主契约：
  1. 超时/abort 用公开 spawnProcess+terminateProcess 整树杀，cmd 子与 node 孙均终止、定时器/监听清理。
  2. stderr 与 stdout 同样受 maxBuffer 上限约束；异常探针喷 stderr 超限时整树终止并以 ERR_CHILD_PROCESS_STDIO_MAXBUFFER 拒绝（派单 65-B / R2-G2-05）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/g2-behavior.test.ts` :: `G2-1 inspect timeout tree-kills cmd child and node grandchild (no orphan)`
  - `tests/fix65b-c3.test.ts` :: `R2-G2-05 execVersionWithTreeKill stderr over maxBuffer tree-kills and rejects`

### REQ-11：日志统一脱敏限长节流
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-3、G2-6，2026-12-20）。
- 原始需求：错误日志不得泄露凭据、不得无限刷日志；先脱敏再限长，持续失败节流。
- 验收场景与真实宿主契约：
  1. Bearer/URL userinfo/key=value/长秘密串脱敏先于 200 字符截断；首条+每第10节流、成功重置。
  2. server/ 与 index.server.ts 全部错误日志出口收敛到 sanitizeLogText（脱敏+限长），不得有原始错误对象直接进日志；静态不变量扫描零命中（派单 65-B / R2-G2-02）。
  3. 派单 100-C DSH-2（新门禁 G1-12 检出的 6 处真实未脱敏出口根治）：生成启动器（dsh-launcher.ts LAUNCHER_BODY）内全部 6 处错误回调 `process.stderr.write`（taskkill 失败/spawn 失败/transcript 清理/projcache 清理/会话清理/总清理）整段诊断经自包含零三方依赖 `sanitizeLogText`——邮箱/Bearer/URL 凭据/密钥键值/≥32 位长秘密串先脱敏再限长 200（含 targetCmd/victim 等拼接段）；固定文案出口保持原样；全文件横扫无遗漏，真实进程级注入（spawn ENOENT 携带敏感文件名）验证 stderr 零明文泄漏。
  4. 派单 134-C DSH-02（诊断日志主目录路径脱敏）：`server/log-sanitize.ts` 新增纯函数 `redactHomePath(text, homeDir?)`——`os.homedir()` 前缀按平台大小写规则归一为 `~`（Windows 大小写不敏感、`\`/`/` 分隔符互通、仅匹配完整前缀不误伤相似用户名），并对其他 `X:\Users\<name>`、`/home/<name>`、`/Users/<name>` 路径段安全脱敏；`managed-provider.ts` base connect 完成/宽限降级两条 `cmd=` 诊断与 `dsh-launcher.ts` 内嵌同构零依赖 `redactHomePath` 的 spawn 失败/transcript/projcache 路径诊断整段（含 err.message 内路径）经其脱敏，OS 用户名不再进入 daemon 日志。`redactHomePath` 绝不并入全局 `redactLogSecrets`/`sanitizeLogText`（Windows 下 tmpdir 位于 homedir 内部，全局改写误伤既有临时目录断言），既有单测零破坏。
  5. 派单 137-A M1（主目录路径脱敏全仓横扫根治，audit-136-z1 必修）：134-C 仅点名 5 出口、未按 SPEC 规则 5 全仓横扫的同类漏网一次统一修复——`dsh-ephemeral-cleanup.ts` transcript/projcache/会话清理失败 warn（victim/target 裸拼 + fs 错误文本）、`dsh-patch.ts` 读/parse/非数组/删除失败 warn（filePath/patchFilePath）、`state-store.ts` 隔离 backup 路径与读失败/备份失败/写降级错误（`#loadBlockedError`/`#runtimeWriteDegradedError` → `persistenceError` → `client/settings-screen.tsx` 设置屏 hint 原样渲染的 UI 展示链源头归一 `~`，含 load 后净化持久化失败 warn）、`dsh-sync.ts` 备份轮转 warn、`engine.ts` 持久化失败节流日志、`managed-provider.ts` base connect 失败与 proxy patch overlay 构建失败 warn、`models.ts` catalog 错误两路（`discoveryError` → 设置屏 hint 展示边界）、`index.server.ts` 背景恢复/初始化错误日志（supplierStore.load() 抛出的原始 fs 错误）逐出口包 `redactHomePath`；维持不并入全局漏斗的正确边界。真实浏览器 verify:ui 增补「损坏隔离 → 设置屏写保护降级 hint 零 OS 用户名/主目录泄漏 → 真实点击隔离并重建恢复」UI 展示边界闭环。全部包裹出口统一为**先脱敏后截断** `sanitizeLogText(redactHomePath(...))`（对照 dsh-launcher.ts:1121/1217/1237 既有正确顺序）：自定义/长主目录路径跨 200 字截断边界时，先截断会截断 home 前缀致 redactHomePath 匹配失败、漏出用户名残片并浪费诊断预算（验收返工 M1-U10 跨边界回归锁定，全仓零倒序残留）。
  6. 派单 140-A DSH-F1/F2（R46 终审 audit-138-z1 立项，RPC→toast 与 session 错误文本边界收口）：宿主透传契约第一手实证（Paseo 0.22.2 app.asar `plugin-process.js:19-21/:850` describeError 仅取 error.message 原样发往客户端）——含主目录路径的 fs 错误（`resetAfterCorruption`/`#persist`/`saveBreakerMutation` 等）经 RPC reject → 宿主透传 → 设置屏 `toast.error(err.message)` 逐字渲染泄漏 OS 用户名。根治按边界收口而非逐出口补丁：新增 `server/rpc-boundary.ts`（`wrapPluginHandler` 统一包装全部 15 个 RPC + statusUpdates 订阅注册、`sanitizeRpcError` 先脱敏后保留 name/code/固定文案、取消类错误 AbortError/CanceledError/ABORT_ERR 原样透传不得变成普通失败、绝不改写 store 内部原始错误对象），`index.server.ts` 全部注册经包装且契约测试枚举 `shared/contracts` 断言边界标记在位（新增 RPC 未走包装自动变红）；成功返回展示文本出口构造点收口（`testSupplierConnection.error`、`syncAfterSupplierMutation.warning`、`breaker.lastError`/`job.lastError` 经 `redactHomePath` 先脱敏后截断、settings-gate read_error、工具 gate invalid_settings 提示）；DSH-F2 `managed-provider.ts` 新增 `redactSessionErrorText` 统一漏斗（供应商密钥+sk-+主目录）覆盖 `shortFailureReason`（日志/lastError/设置页 hint 三去向）与 `failRequest`/`failPrompt`/`failManagedOpen` 直接交给宿主的 session 错误文本；engine `errorMessage` 仅主目录脱敏（不并入凭据漏斗，保持 classifySupplierFailure 分类输入稳定）。功能数据（导出 bundle/baseURL/sourceProfile 等回传或操作用字段）不脱敏。真实浏览器 verify:ui 增补「运行时写降级 + fs 故障注入 → 真实点击隔离并重建/全部清除 → 两条失败 toast 零主目录/用户名且错误码可读 → 故障清除后重建恢复闭环」，桥接 reset/clear 改经真实注册边界 handler（不再重复实现 handler 逻辑）。
  7. 派单 140-A 补充（139 只读横扫出口并入 + 统一验收样例）：路径脱敏升级双层——`log-sanitize.ts` 统一扫描器（与 MFO/RWS/SW 139 横扫同语义，自包含）：引号内整段遮罩、UNC/`\\?\`/file:///盘符正反斜杠/POSIX 绝对路径全覆盖、无引号跨空格延伸（后续段含分隔符/扩展名/中文才继续，遇普通词/分隔符/URL 协议头/行尾停止）、全角标点硬边界、宁多遮不漏、幂等、先脱敏后截断。`redactHomePath`（日志级）主目录类整段归一 `~`（含其他用户 home 段、file:// 与 \\?\ 主目录形态），非主目录绝对路径保留用于排障；新增 `redactAbsolutePaths`（显示级）全部绝对路径遮罩（主目录类 `~`、其余 `[路径已隐藏]`）。显示级接线：rpc-boundary `sanitizeDisplayText`/`sanitizeRpcError`、models.ts discoveryError 两路、state-store 展示构造（loadBlockedError/runtimeWriteDegradedError/buildSupplierStatuses.lastError/listRecentJobs.lastError/notificationError）、settings-gate read_error、managed-provider failRequest/failPrompt、engine 用户通知正文嵌入错误文本处；持久化账本 recordFailure 与直接 fs 错误日志出口保持日志级（非主目录路径排障保留）。launcher 内嵌 redactHomePath 同构升级（String.raw 生成体 node --check 通过）。功能数据显式保留：exportToLocalDsh 返回 backupDir（用户导出目标）、导出 bundle/baseURL/sourceProfile/ids、正常 URL/MIME/命令/纯中文。统一验收：`tests/fixtures/path-redaction-vectors.json`（20 条合成样例仓内副本）+ `tests/path-redaction-vectors.test.ts` 逐条 mustNotContain/mustContain/幂等 + 长前缀跨 200/500 截断边界（显示级全样例、日志级主目录类样例）。旧前缀替换契约（DSH-02-U1/U4 精确断言、M1-W1 部分 wiring）按整段遮罩更强契约升级，非削弱。
  8. 派单 154-A 根因修复（假设 b 影响产品）：`index.server.ts` 的 best-effort `pruneStaleBreakers` 统一入口（目录刷新回调、启动加载后、供应商变更同步、懒加载刷新）不再以 `.catch(() => undefined)` 静默吞错。写盘失败经 `createFailureThrottle` 节流记录（连续失败第 1 次与每第 10 次，成功调用后重置连续失败计数），日志固定 `[dsh-orchestrator] Stale breaker prune persist failed (xN): ...` 且错误文本先经 `sanitizeLogText(redactHomePath(message))` 脱敏限长（路径不回显、总长 ≤320）；失败不提前改内存或磁盘状态，下一次目录刷新再次调用 prune 即自动重试；disposed 或 StateStore `write aborted` 不计失败不报日志；StateStore 既有有界瞬态重试与连续 3 次写失败降级语义不变。
  9. 派单 207-C DSH-07（lean 连接 SDK 日志统一漏斗 + 安全停机）：`LocalDaemonClient` 注入同步母版的 `createSanitizedSdkLogger`（`#openClient` 传 `logger`，正常连接/恢复含已 connected 快路径调用 `reset()`），真实 lean SDK 的原始 Error/对象/敏感字段/邮箱/Bearer/密钥/主目录不得绕过脱敏限长直达 stderr；按稳定键首条+每第 10 条（或心跳）节流，恢复重置后下一条同键失败立即输出。`withPaseoApi` 不把可提前中止的 per-call signal 交给 `createPaseoApi`（SDK abort listener 的裸 `console.error("API subscription cleanup failed")` 旁路），回调仍收到 signal 协作取消；API 由显式 `dispose()` 后 `close()` 收尾，超时/停止仍及时拒绝且清理一次。SDK 自身 `console.error` 残余属上游边界，不夸大为插件已产生。
  10. 派单 215-B（同步 213-M 共享脱敏母版，EMAIL-01 / Z2-211-01/02/06）：`sync-gates --apply --repos dsh-orchestrator` 同步 `shared/private-text-redaction.ts`、292 条 `tests/fixtures/path-redaction-vectors.json` 与共享模板 `server/local-daemon-connection.ts`。`LocalDaemonClient` 默认注入的共享 `createSanitizedSdkLogger()`（默认 console sink、默认 800 字行上限）在每个字符串序列化预截断与最终行限长前均调用修正后的共享 `redactAndCapLog`：句末 `.`/`-` 在 TLD 校验前裁出语义域名、邮箱先于长秘密串规则识别、截断前完成遮蔽，因此 `{"err":{"name":"Error","message":"SMTP rejected alice@example.com."}}` 输出为保留句末句点的 `SMTP rejected [邮箱已隐藏].`，无需本仓新增正则。`tests/fix-215b-sdk-logger-email.test.ts` 经真实 `LocalDaemonClient.connect()` 取回默认注入的 logger，经真实默认 console sink 捕获并扫描 0–220 字前缀共 221 例，每例断言恰输出一条 `[sdk:error] notify …`、含 `SMTP rejected [邮箱已隐藏].` 且零 `alice`/`example`/`@example`/`alice@` 明文或片段。
  11. **217-M 续同步与五类边界强回归（派单 218-B）**：`sync-gates --apply --repos dsh-orchestrator` 将 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）与 353 条 `tests/fixtures/path-redaction-vectors.json` 同步为 217-M 根治版。默认共享 `createSanitizedSdkLogger()`（默认 console sink，每例恰一条 `[sdk:error] notify …`、≤800 字，派单 220-B 阶段一按真实默认值更正）与 `redactLogSecrets`/`sanitizeLogText`/`redactAndCapLog` 精确输出：`SMTP rejected alice@example.com-please` → `SMTP rejected [邮箱已隐藏]-please`；`alice@example.中国`、`alice&bob@example.com`、`"alice ops"@example.com` → `[邮箱已隐藏]`；`联系 alice@例子.公司失败` → `联系 [邮箱已隐藏]失败`，尾词「失败」保留绝不被吞；`icon@2x.webp`、`left-pad@1.3.0-rc` 及句内形态原样可读，不出现 `[邮箱已隐藏]`/`[REDACTED]` 误遮。`tests/fix-215b-sdk-logger-email.test.ts` 两条 218-B 强回归绑定如下。
  12. **派单 220-B 阶段一（219-Z1-06 默认上限口径更正与超长回归；219-Z1-05/03 历史核对与同类清理）**：默认共享 `createSanitizedSdkLogger()`（`LocalDaemonClient` 构造默认注入，不传 `maxLength`）的真实行上限是共享母版 `SDK_LOG_DEFAULT_MAX_LENGTH = 800`，不是 200；200 字仅见于 reporter 等显式注入 `{ maxLength: 200 }` 的生产配置。`tests/fix-215b-sdk-logger-email.test.ts` 把默认 logger 的断言消息由「200-char cap」更正为默认真实 800，并新增超长输入用例（派单补充后的最终设计）：① 无邮箱超长正文 `notify ` 加 400 个 `word ` 重复时，默认 logger 恰输出一条 `[sdk:error] notify …`、整行长度恰为 800、以 `…[truncated]` 收尾；② 邮箱横跨 800 字截断边界的前缀长度扫描：默认事件行前缀 12 字、正文预算 788 字且截断标记 12 字计入预算，红敏后正文最多保留前 776 字；用普通可读填充（`xy ` 周期，不含长秘密串）令原始邮箱 `alice@example.com` 的前 keep 个字恰落在保留区，依次扫描 keep=2..15——keep=2..4 截断点落在本地部内部，keep=5 保留完整本地部、@ 是下一个被截字符，keep=6 保留到 `alice@` 跨过 @，keep=7..15 落在域名标签、点与 TLD 首字母之间（keep=16 的 `alice@example.co` 已是语法完整、以真实 `.co` 结尾的邮箱，先截断后脱敏也可能整体遮掉，无法判别顺序故不取）；逐个断言整行恰 800、以 `…[truncated]` 收尾、对应的原始邮箱前缀片段（`al`、`ali`、…、`alice@example.c`）绝不残留、keep≥6 不残留 @、keep≥7 包含完整 `[邮箱已隐藏]` 占位。负向验证：仅在日志目录副本把默认 logger 改为先按 `bodyBudget - 标记长度` 截断原始正文再交给 `redactAndCapLog`（仓库运行时/默认值零改动），结果 exit 1、4 条中仅 220-B 用例红（3 pass/1 fail），首处 keep=2 本地部残留原始片段 `al`；独立负向探针确认 keep=2..15 共 14/14 均残留原始片段且整行仍为 800。运行时 `createSanitizedSdkLogger()` 默认值、`server/local-daemon.ts` 注入与全部生产代码零改动。本条只更正文档与测试口径并补足断言覆盖。
  13. **220-M 定稿母版同步与五类边界强回归（派单 220-B 阶段二）**：`sync-gates --apply` 将 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）、444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）与共享模板 `server/local-daemon-connection.ts` 同步为 220-M 定稿版；当前向量计数 444 条，215/217/218 历史条目数字保持原样；默认 SDK logger 仍为真实默认值 800。`redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 及真实默认共享 SDK logger（默认 console sink，每例恰一条 `[sdk:error] notify …` 且整行精确）输出并幂等：引号内含 @ 的 `"alice@example.com"@example.org` 整封遮为 `[邮箱已隐藏]`；RFC 域字面量 `user@[192.168.1.1]` 整封遮蔽；新增已委派中文 TLD `alice@example.网站优化` → `[邮箱已隐藏]优化` 保留尾词「优化」；真实 `.mov` 后缀 `alice@example.mov` 遮蔽；资源名 `clip@2x.mov` 原样保留不误遮。`tests/fix-215b-sdk-logger-email.test.ts` 两条 220-M 强回归在旧副本红基线 4/6、同步后定向 6/6 绿，绑定如下。
  14. **224-M 正式母版续同步与默认遮蔽收紧回归（派单 224-C）**：`sync-gates --apply --repos`（仅本批五仓）将 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `728c3557…`）同步为 224-M 正式母版；**当前向量计数 475 条**（原 444 条追加 31 条 `d224-*`，历史条目数字保持原样）；共享 `server/local-daemon-connection.ts` 仍与模板逐字节一致，默认 SDK logger 800 字上限不变。契约改为默认遮蔽、仅放行三类整域名例外（资源扩展名、数字密度资源名、完整版本号）；混写变音符/组合符 IDN、版本前缀真实 TLD、预发布词表外真实 TLD（`dev`/`next`/`zip` 等）与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮蔽并保留句末标点、词缀与正文词；完整版本 `pkg@2.0.0-beta.1`/`pkg@1.3.0-rc`、资源扩展名 `report@example.docx`/`icon@example.woff2`、数字密度资源 `clip@2x.mov`/`data@2x.map`、常见非地址令牌 `pkg@1.2.3`/`actions/checkout@v4.1.1` 及非邮箱形态 `alice@example.c`/`alice@example.com1.2` 原样保留，无新增业务日志误伤。`tests/fix-215b-sdk-logger-email.test.ts` 两条 224-M 强回归经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 与真实默认共享 SDK logger 精确断言并幂等，同步后的母版上定向与全套门禁均通过；既有测试期望零变更，无需适配旧断言；绑定如下。
  15. **228-M 母版同步、PEM 私钥整块脱敏与 SDK logger 默认全路径隐藏回归（派单 228-C）**：`sync-gates --apply --repos remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 仅同步三仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`）、**487 条** `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a494b1f3…`）与共享 `server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`）逐字节对齐 228-M 母版；当前向量计数 487 条（原 475 条追加 12 条 `d228m-*`，历史条目数字保持原样）。母版在凭据阶段新增线性 PEM 私钥整块脱敏：标准 `BEGIN … PRIVATE KEY`（含 `PRIVATE KEY`/`RSA`/`EC`/`DSA`/`OPENSSH`/`ENCRYPTED PRIVATE KEY`）与 `PGP PRIVATE KEY BLOCK` 闭合块含头尾、全部体行与不足 32 字短末行整体替换为单个凭据占位符；未闭合/上游截断态 fail-closed 吞并头及后续 PEM 负载行；`CERTIFICATE`/`PUBLIC KEY`/`RSA PUBLIC KEY`/`PGP PUBLIC KEY BLOCK` 不误伤。`createSanitizedSdkLogger` 默认 `pathMode:"all"`（仅显式 `"home"` 恢复旧诊断可读 opt-in）：`/etc`、`/opt`、`/var`、`C:\ProgramData`、`D:\CorpSecrets`、UNC 等非主目录绝对路径在对象值与 msg 原文统一 `[路径已隐藏]`，主目录 `~`，凭据（含 PEM 整块）/邮箱/截断/节流契约保留；默认共享 SDK logger 仍为真实默认 800 字上限；导出 `redactAndCapLog` 仍默认 `mode:"home"` 不变。本仓日志出口：`redactLogSecrets`/`sanitizeLogText` 整块输出 `[REDACTED]` 并保留原始换行，`redactAndCapLog` 与默认共享 SDK logger 折行后输出 `<REDACTED>`。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 228-M 强回归（旧副本红基线 2 失败、同步后定向 10/10 绿）：合成假 PEM 闭合短末行/未闭合截断经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=2000）/`redactAndCapLog` 与真实默认共享 SDK logger（默认 console sink）精确断言并幂等；共享 SDK logger 默认隐藏 home、/etc、/opt、/var、`C:\ProgramData`、`D:\CorpSecrets`、UNC 合成路径且普通诊断保留。`tests/path-redaction-vectors.test.ts` 因新增 `d228m-pem-public-keys-preserved` 长 390 字超过日志出口默认 cap=200：先以足够大 cap 核验完整脱敏日志保留全部 mustContain 原文，再锁定默认输出严格等于其 200 字截断视图；短向量断言强度不变，既有测试期望零变更（仅测试适配）。绑定如下。
- 验证级别：`auto`
- 自动化验证：
  - `tests/log-sanitize.test.ts` :: `sanitizeLogText redacts BEFORE capping so a secret straddling 200 chars never leaks a partial`
  - `tests/log-sanitize.test.ts` :: `failure throttle logs 1st + every 10th and resets on success`
  - `tests/fix65b-c2.test.ts` :: `R2-G2-02 no raw error-object dumps in dsh server/entry log exits (C2 convergence)`
  - `tests/dsh-launcher.test.ts` :: `DSH-2: launcher body defines a self-contained sanitizeLogText`
  - `tests/dsh-launcher.test.ts` :: `DSH-2: every error-bearing stderr write in the launcher body is wrapped`
  - `tests/dsh-launcher.test.ts` :: `DSH-2: real launcher spawn-failure stderr is sanitized end-to-end`
  - `tests/model-fetcher.test.ts` :: `DSH-04: redactSecretFromError strips URL userinfo, sensitive query params, and common key prefixes while keeping valid JSON`
  - `tests/log-home-redaction.test.ts` :: `DSH-02-U1: redactHomePath 将主目录前缀归一为 ~`
  - `tests/log-home-redaction.test.ts` :: `DSH-02-U2: base connect 完成/宽限降级日志的 cmd 归一为 ~`
  - `tests/log-home-redaction.test.ts` :: `DSH-02-U3: 真实 launcher spawn 失败 stderr 的 targetCmd 与错误文本归一为 ~`
  - `tests/log-home-redaction.test.ts` :: `DSH-02-U4: launcher body 内嵌同构 redactHomePath`
  - `tests/log-home-redaction.test.ts` :: `DSH-02-U5 wiring: managed-provider 两条 baseCmd 诊断均经 redactHomePath`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U1: ephemeral transcript 清理失败 warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U2: ephemeral projcache 清理失败 warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U3a: dsh-patch 畸形 YAML parse 失败 warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U3b: dsh-patch 非数组 YAML warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U3c: cleanupPatchFile unlink 失败 warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U4: state-store 根损坏隔离 backup 路径归一为 ~`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U5: state-store 读失败`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U6: state-store 连续写失败降级`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U6b: state-store load 后净化持久化失败 warn`
  - `tests/server-entry.test.ts` :: `154-A: transient prune persist failure logs a throttled sanitized warning, keeps durable state, and the next refresh retries and resets the streak`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U7: managed-provider base connect 失败 warn`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U8: models catalog 错误`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-W1 wiring: 全仓同类出口横扫`
  - `tests/log-home-redaction-m1.test.ts` :: `M1-U10: 自定义主目录路径跨 200 字截断边界必须先脱敏后截断`
  - `tests/ui-e2e/verify-ui.mjs` :: `写保护降级 hint 主目录脱敏`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 resetState：重建状态 fs 错误的 home 路径不得进入 RPC reject 文本`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 clearBreaker：清除熔断 fs 错误的 home 路径不得进入 RPC reject 文本`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 importFromLocalDsh：导入落盘失败的 home 路径不得进入 RPC reject 文本`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 fetchSupplierModels/testSupplierConnection：上游 500 响应体中的 home 路径须脱敏（抛错与展示文本两条出口）`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 getSnapshot/statusUpdates：熔断 lastError 展示文本不得携带 home 路径（成功返回出口）`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F2 dsh_dispatch：spawn 失败（含 home 路径）经工具边界的 reject 文本须脱敏且保留取消语义`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F2 dsh_dispatch：不确定传输错误保留的 job.lastError 展示文本不得携带 home 路径`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 dsh_pool_status：工具返回的快照展示文本不得携带 home 路径`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 设置无效/读取失败：工具 gate 提示文本不得携带 home 路径`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 固定文案与功能数据不被包装改变：disposed/ID 冲突/跨 origin 文案原样保留`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 结构性：全部契约（含订阅）在注册边界走统一脱敏包装——新增未包装自动变红`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 sanitizeRpcError：主目录变体/大小写/混合斜杠/非 home 路径不误伤/类型码保留/原对象不改`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 取消类错误原样透传：AbortError/CanceledError/ABORT_ERR 不得变成普通失败`
  - `tests/rpc-boundary-leak-140a.test.ts` :: `DSH-F1 先脱敏后截断：主目录跨 200 字截断边界不泄漏用户名残片（M1 顺序回归）`
  - `tests/ui-e2e/verify-ui.mjs` :: `140-A DSH-F1：重建状态/清除熔断失败 toast 主目录脱敏且仍可读（真实浏览器点击流）`
  - `tests/path-redaction-vectors.test.ts` :: `显示级全路径遮罩 + mustContain + 幂等`
  - `tests/path-redaction-vectors.test.ts` :: `日志级主目录类达标 + mustContain + 幂等`
  - `tests/path-redaction-vectors.test.ts` :: `字截断边界仍不残留`
  - `tests/fix-207c-sdk-logger.test.ts` :: `DSH-07: LocalDaemonClient injects the shared sanitized/throttled SDK logger into the real lean client and resets it on successful reconnect`
  - `tests/fix-207c-sdk-logger.test.ts` :: `DSH-07: shared createSanitizedSdkLogger from the synced master sanitizes raw Error/object payloads, throttles and resets`
  - `tests/fix-207c-sdk-logger.test.ts` :: `DSH-07: withPaseoApi never gives its abortable callback signal to createPaseoApi; explicit dispose/close owns API teardown`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `215-B DSH: shared SDK logger default sink masks SMTP rejected alice@example.com. across the 0–220 prefix scan`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `218-B DSH: default shared SDK logger and log-sanitize funnels mask hyphen-suffix, IDN, ampersand and quoted-local emails exactly`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `218-B DSH (229-1 U2): log-sanitize funnels and SDK logger mask asset multipliers; exact P2 left-pad@1.3.0-rc stays readable`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `220-B DSH: default shared SDK logger enforces the real default 800-char cap on overlong input with redaction before truncation`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `220-M DSH: default shared SDK logger and log-sanitize funnels mask quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD exactly and idempotently`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `220-M DSH (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through log-sanitize funnels and SDK logger`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `224-M DSH: default shared SDK logger and log-sanitize funnels mask mixed IDN, version-prefixed real TLD and digit-suffix labels exactly and idempotently`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `224-M DSH (229-1 U2): asset/non-P2 forms are masked; exact P2 versions and coordinates stay verbatim`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `228-M DSH: log-sanitize funnels and default shared SDK logger mask whole PEM private-key blocks including short final lines and truncated tails`
  - `tests/fix-215b-sdk-logger-email.test.ts` :: `228-M DSH: default shared SDK logger hides non-home absolute paths while keeping home as ~ and plain prose`
  - `tests/local-daemon.test.ts` :: `LocalDaemonClient.withPaseoApi manages short-lived PaseoApi lifecycle and aborts cleanly on dispose()`

### REQ-12：dist-tags 超时监听移除与 /models 在途取消
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-4、G2-5，2026-12-20）。
- 原始需求：重复超时不累积 abort 监听；插件停用/取消时在途 /models 请求立即取消而非跑满超时。
- 验收场景与真实宿主契约：
  1. 同 signal 重复整体超时监听数不增长；在途 abort 立即拒绝并销毁套接字。
  2. /models 的首次请求与两条重试路径（瞬时网络错误、502/503/504 网关）均贯通 signal/isDisposed；重试在途 abort 同样立即取消（派单 65-B / R2-G2-01）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/g2-behavior.test.ts` :: `G2-4 fetchDshDistTags overall timeout removes its abort listener (no accumulation)`
  - `tests/g2-behavior.test.ts` :: `G2-5 fetchUpstreamModels abort cancels in-flight request promptly`
  - `tests/fix65b-c3.test.ts` :: `R2-G2-01 fetchUpstreamModels abort cancels in-flight RETRY request promptly`

### REQ-13：调度固定 DeepSeek，只按任务选择推理等级（派单 141 / R51）
> **2026-12-23 派单 166（R65）**：默认仍固定 DeepSeek 且 `dsh_followup` 仍只调整推理等级；唯一新增的程序化换模型通道为 REQ-14 的难题升级（`dsh_dispatch` 传 `escalateFromJobId` + `escalationReason`，程序核验后新建会话改用实时目录最新千问 max）。两者冲突处以 REQ-14 为准，旧任务迁移、忽略 `model` 入参等 REQ-13 规则保持不变。
> **2026-12-23 派单 154-A（F-154A-01/F-154A-02）**：`shared/settings.ts` 拆为两仓唯一共用分级文字 `SCHEDULING_THINKING_TIERS`（只含任务复杂度→档位以及「模型未声明想要的档位时取最接近的已声明档。」；不声明任何入口的省略/auto 默认）与派发入口专属 `SCHEDULING_DISPATCH_DEFAULT_SEMANTICS = "通过 dsh_dispatch 派发时省略则默认 high。"`。仅 `dsh_dispatch` 的提示词与工具描述携带派发省略默认；`dsh_followup` 只拼共用分级文字并保留「省略则沿用原任务等级」，不得出现「省略时默认 high」。两仓测试对实际导出常量/实际渲染文字计算同一固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 并比对。提示词第 6、7 条及 `dsh_dispatch` 描述限定其约束只针对本机经 `dsh_dispatch` 派发的任务；同一会话同时带有跨主机主控规则时，用 `create_agent` 派往其他主机的 `dsh-managed` 会话及其推理等级、全部耗尽后的降级按跨主机主控规则执行。只动提示词、常量、注释、文档与测试。
- 状态：`active`
- 来源：用户原始要求（派单 141，R51，2026-12-22）：跨主机协同插件（CHO）与 DSH 智能调度插件（dsh）调度 DSH 时统一使用 DeepSeek；推理等级由 AI 根据任务自行决定；AI 不再自行选择模型。
- 原始需求：调度 DSH 时由程序锁定 DeepSeek 系列模型（实时目录解析，不写死带日期版本名），AI 只根据任务选择推理等级，不再自行选择或改选模型；设置页提供单一“调度模型（DeepSeek）”选择，旧持久化字段与手动会话布局保持兼容。
- 验收场景与真实宿主契约：
  1. 唯一调度模型解析 `resolveSchedulingModel`：目录同时含 qwen/glm/deepseek 时派发必为 DeepSeek；多个 DeepSeek 按确定自然版本规则取最新且与目录顺序无关；设置 `routingRoles.schedulingModel` 指定了当前可用的 DeepSeek 时优先，指定不可用或非 DeepSeek 时忽略并取最新；实时目录无 DeepSeek 返回 `no_models`，目标 DeepSeek 全部供应商熔断/耗尽返回 `all_exhausted`，两者均不得改用其他模型或落盘假任务。
  2. `dsh_dispatch` / `dsh_followup` 公开入参去掉可选 `model`；旧调用仍传 `model`（如 qwen/glm）时被忽略且不报错，实际模型不变；派发/返工成功返回体额外写明 `model` / `modelName` / `targetModel`（实际 DeepSeek 模型名），保留 `modelId` 复合目录 ID 兼容；实际落点子代理的 provider 与配置均为该 DeepSeek。
  3. 派发、返工、重启恢复后的返工/切源全部经同一解析入口：旧任务记录 targetModel 为 qwen/glm 时，下次返工复用原会话并原地切到 DeepSeek，保留上下文与 followup 历史；健康运行中的旧回合不被打断、不迁移；旧任务遇到额度失败时切源解析为 DeepSeek，新任务仅在同一个 DeepSeek 模型的多个供应商间按现有优先级/熔断/半开探针切源。
  4. 调度推理等级由 `resolveSchedulingThinkingOption` 按模型实际声明档位给出：`dsh_dispatch` 省略/空/`auto` 默认 `high`；`dsh_followup` 省略沿用原任务请求档位（旧任务缺失或 `auto` 时归一为 `high`）；请求的目标档未在已声明且属于官方顺序的档位中时取最接近的已声明档，等距取更高档；显式入参 low/high/max 生效；DeepSeek 仅声明 low/high/max 时 medium→high、xhigh→max、minimal/off→low；请求值仍按请求记录、实际透传/落点为安全映射后的声明档。明确不支持推理的模型返回 `null`/`thinkingEnabled:false`，不伪造档位。手动新建 DSH 会话省略/auto 仍取所选模型最高档、显式档位仍校验，逻辑不变。
  5. 提示词、dsh_dispatch / dsh_followup / dsh_pool_status 工具描述只保留固定 DeepSeek 与推理等级决策口径。两仓唯一共用分级文字为 `SCHEDULING_THINKING_TIERS`，逐字为：「范围明确的只读检索、机械修改用 low 或 high；方案已定的实现、写测、常规排障用 high；根因不明的疑难、并发与状态机、架构决策、高风险评审用 max；拿不准用 high；模型未声明想要的档位时取最接近的已声明档。」（对应 `resolveSchedulingThinkingOption`：在已声明且属于官方顺序的档位中取最近，等距取更高；明确不支持推理的模型返回 null 不启用推理）。`SCHEDULING_DISPATCH_DEFAULT_SEMANTICS`「通过 dsh_dispatch 派发时省略则默认 high。」只进入 `dsh_dispatch` 的提示词与工具描述（含 `dsh_dispatch` 入参 describe）；`dsh_followup` 描述只拼共用分级文字并保留「省略则沿用原任务等级」，不携带派发默认、不含「省略时默认 high」。`cross-host-orchestrator` 的渲染文字与本常量逐字相同；两仓测试对实际导出常量（DSH）与实际渲染文字（CHO）计算同一固定 SHA-256 `ee9d89c6ef8815a5b4326ca3cff11d7a45e24324992fc99da865a32534c88d8e` 并比对，不得只比测试自抄副本。不再罗列其他模型擅长项、不再说可改选其他模型、不写死带日期模型名；动态上下文只展示当前解析到的 DeepSeek 与其已声明档位。
  6. 设置页：旧默认/快速/复杂三角色合并为一个“调度模型（DeepSeek）”选择，含“自动（DeepSeek 最新版本）”，只列已启用供应商的 DeepSeek 模型；无 DeepSeek 时仍显示该行并给出“未发现可用的 DeepSeek 模型…不会改用其他模型”的清楚提示，仅保留自动项。真实浏览器（真实 React/DOM + 真实 SupplierStore 落盘）在 1280 桌面与 390×844 宽均完成选择、保存、重开页面保留断言；390 宽无裁切、document 与滚动壳体无横向溢出。
  7. 旧设置兼容：`routingRoles.defaultModel/fastModel/complexModel` 继续原样读取、更新、导出与落盘，不迁移不丢弃；新增 `routingRoles.schedulingModel`（空=自动，只接受 DeepSeek 名称）。旧 `defaultModel` 仍是手动新会话/托管目录默认来源（空时旧规则仍优先 qwen4-max 再 isDefault/首个），调度器不再读取它；旧客户端只提交三字段或旧导出包缺 schedulingModel 时，merge/更新保留已有调度选择，不覆盖新字段。`buildProviderCatalog`/`resolveEffectiveDefaultModelName` 手动默认保持不变。
  8. 派单 143-A DSH02（audit-142-z1 §3.3 必修，R51 引入；对上文场景 3 的明确化）：既有 DeepSeek 任务以 `job.targetModel` 钉定，返工与切源两条路径都经 `#resolveSchedulingTarget(models,{pinModel})`。任务期间目录出现更新 DeepSeek 版本或用户改选其他型号时，返工仍钉定原型号并只按任务调整推理等级（`followupUpdate`/运行时模型名保持原型号，不触发换型号）；原型号在实时目录中不可用（精确与大小写不敏感均未命中）时：返工返回 `status:"pinned_model_unavailable"` 并给出原型号、原因与“不会静默更换其他型号/其他厂商”的说明，不改写 job、不写 followup 计数/历史、不创建或切换子代理；运行中额度失败切源终态 `failed`（`lastError`/通知说明原型号不可用且不换型号，保留失败时原型号运行时记录），不得切到更新 DeepSeek 或 qwen/glm。旧 qwen/glm/空/其他厂商目标不传 pinModel，迁移规则保持现状；新任务仍按唯一解析取最新/指定 DeepSeek。
  9. 派单 143-A DSH06：非推理 DeepSeek 的返回值、任务记录、快照不写名义 `high`，如实 `thinkingOptionId:null`/`thinkingEnabled:false` 且不转发 thinkingOption，详见 REQ-07 场景 4。
  10. 派单 154-A（F-154A-02 同类消除）：提示词第 6、7 条及 `dsh_dispatch` 工具描述的禁用/接手/耗尽约束只适用于本机、经 `dsh_dispatch` 派发的任务（含其返工）。若会话同时带有跨主机主控规则，用 `create_agent` 派往其他主机的 `dsh-managed` 会话及其推理等级、以及本机 DSH 不可用/无可用 DeepSeek/全部供应商耗尽后的降级（含降级到跨主机主控规则指定的备选执行器）按跨主机主控规则执行。提示词不得在禁用 `dsh_followup` 时仍点名该工具。
- 验证级别：`auto`
- 自动化验证：
  - `tests/audit-143a.test.ts` :: `DSH02: 既有 DeepSeek 任务返工只改推理等级——任务期间出现更新 DeepSeek 版本仍钉定原 job.targetModel`
  - `tests/audit-143a.test.ts` :: `DSH02: 既有 DeepSeek 任务原型号下架时返工明确失败并说明，绝不换到更新型号或旧 qwen`
  - `tests/audit-143a.test.ts` :: `DSH02: 既有 DeepSeek 任务额度失败切源时原型号下架——终态 failed 并说明，不切到新版本/其他厂商`
  - `tests/audit-143a.test.ts` :: `DSH02: 新任务规则不变——目录出现新 DeepSeek 后新建任务仍按唯一解析取最新版本`
  - `tests/deepseek-only.test.ts` :: `派发固定选 DeepSeek：目录含 qwen/glm/deepseek 时传旧 model 不改变结果、不报错且返回实际模型`
  - `tests/deepseek-only.test.ts` :: `多个 DeepSeek 版本按确定规则取最新：语义版本优先、同版本较新日期胜出且与目录顺序无关`
  - `tests/deepseek-only.test.ts` :: `用户在设置中指定可用 DeepSeek 时生效，否则自动取最新；调度选择不占用手动默认字段`
  - `tests/deepseek-only.test.ts` :: `无可用 DeepSeek 返回 no_models 并说明原因，有 qwen/glm 也不改用其他模型`
  - `tests/deepseek-only.test.ts` :: `DeepSeek 全部供应商耗尽返回 all_exhausted，不落到仍可用的 qwen/glm`
  - `tests/deepseek-only.test.ts` :: `推理等级按入参生效、省略为 high、auto 归一到 high、未声明档位按最近已声明档安全映射`
  - `tests/deepseek-only.test.ts` :: `旧 qwen/glm 任务下次返工切到 DeepSeek，保留子会话并只按推理等级升级`
  - `tests/deepseek-only.test.ts` :: `插件重启后从磁盘恢复旧 qwen 任务：健康运行中的回合不被打断，下次返工才切到 DeepSeek`
  - `tests/deepseek-only.test.ts` :: `重启恢复遇旧 qwen 任务额度失败时切源到 DeepSeek；正常运行中的 DeepSeek 只在同模型供应商间切源`
  - `tests/deepseek-only.test.ts` :: `提示词、工具描述与状态说明只保留 DeepSeek 推理等级决策，不再要求 AI 自选或改选模型`
  - `tests/deepseek-only.test.ts` :: `R51-drift: actual exported tier wording matches the fixed cross-repo SHA-256 and dispatch-only default stays out of followup`
  - `tests/deepseek-only.test.ts` :: `F-154A-02: DSH prompt scopes local-only constraints to this host's dsh_dispatch tasks and defers cross-host create_agent/fallback to cross-host controller rules`
  - `tests/deepseek-only.test.ts` :: `旧设置文档与导出包兼容：旧三字段与自定义数据不丢，缺失新字段时读取/合并导入均安全`
  - `tests/dynamic-model-lock.test.ts` :: `dispatchJob ignores a legacy model argument, locks the newest DeepSeek and only honors thinkingOptionId`
  - `tests/dynamic-model-lock.test.ts` :: `followupJob only adjusts reasoning level on the fixed DeepSeek model and keeps original job pin when omitted`
  - `tests/dynamic-model-lock.test.ts` :: `dynamic prompt context shows only DeepSeek resolution and its declared thinking levels; legacy roles stop steering scheduling`
  - `tests/errors-and-models.test.ts` :: `scheduling defaults follow DeepSeek metadata while manual new-session defaults stay unchanged`
  - `tests/errors-and-models.test.ts` :: `DeepSeek family matching uses token boundaries and version comparison is natural and deterministic`
  - `tests/errors-and-models.test.ts` :: `prompt and tool descriptions guide thinking-level-only selection under the fixed DeepSeek model`
  - `tests/errors-and-models.test.ts` :: `scheduling prompt ignores non-DeepSeek catalogs and never recommends other models`
  - `tests/server-entry.test.ts` :: `dispatch/followup drop legacy model and keep only thinkingOptionId; pool_status can still query a specific model`
  - `tests/server-entry.test.ts` :: `dsh_dispatch/followup schemas drop model and descriptions carry only fixed-DeepSeek thinking guidance`
  - `tests/server-entry.test.ts` :: `Layer 1 supplier RPCs remain active while auto-dispatch is disabled, refresh catalog, and drive dynamic prompt injection`
  - `tests/prompt-boundary.test.ts` :: `buildOrchestratorPrompt and buildDispatchToolDescription survive malicious model names / thinking ids`
  - `tests/settings-screen.test.ts` :: `SupplierManagerSection supports add, fetch models, select, save, role routing, manual export confirm, and delete`
  - `tests/ui-structure/dsh-settings-structure.test.ts` :: `manager: the single scheduling-model select occupies one divided card slot; legacy role selects are gone (R51)`
  - `tests/ui-e2e/verify-ui.mjs` :: `派单 141：无 DeepSeek 模型时桌面与 390 宽都给出清楚提示，只渲染“自动”选项且不横向溢出`
  - `tests/ui-e2e/verify-ui.mjs` :: `派单 141：真实浏览器桌面选择调度模型→保存→重开保留，只列 DeepSeek 与自动`
  - `tests/ui-e2e/verify-ui.mjs` :: `派单 141：390×844 窄屏真实选择另一个 DeepSeek→保存→重开保留，无裁切无横向溢出`

### REQ-14：默认 DeepSeek、最高档连续两轮未完成后的程序核验升级链（派单 166 / R65）
- 状态：`active`
- 来源：用户原始需求（派单 166，R65，2026-12-23）：默认 DeepSeek；高难度任务在最高档连续两轮没有完成主体时换新会话、细化派单，可升级到实时目录最新 qwen max；返工两轮仍不达标或不可用再转 Gemini Neon；每次换模型记录原因和结果；用户当次指定模型仍最优先，GLM 不进入升级链。DeepSeek 因供应商耗尽/403/熔断不可用不是升级理由，仍按现有换供应商/降级/主会话接手规则。
- 原始需求：`dsh-orchestrator` 必须由程序（不是仅提示词）核验升级条件，不恢复 AI 自由选模型。`dsh_dispatch` 新增可选 `escalateFromJobId`、`escalationReason`（传前者时后者必填 1～500 字），不新增 `model` 参数；旧调用夹带 `model` 仍被忽略。全部条件满足才创建升级任务，否则返回 `status:"escalation_rejected"` 并写明缺失条目，不建任务、不回落 DeepSeek；目录没有千问 max 返回 `status:"escalation_unavailable"` 并提示主会话接手。
- 验收场景与真实宿主契约：
  1. 程序核验 a～e 全部满足才放行，任一缺失单独拒绝：a. 原任务存在且属于同一父会话；b. 原任务已结束不在运行；c. 原任务目标是 DeepSeek；d. 原任务在该模型实时声明的最高档上已正常结束至少两轮（首轮或返工都算；限流、断网、取消、报错轮次不算；非最高档轮次不算）；e. 原任务没有升级过，重复请求及并发请求都不得建出第二个升级任务。拒绝结果列出缺失项，不创建任务、不回落 DeepSeek。
  2. 任务记录持久化逐轮推理等级与结局（`rounds`），旧记录缺字段时按“无法证明”拒绝并说明，不猜测；状态编解码兼容旧文件，旧文件缺新字段可加载，未知字段在加载/保存后不丢失。
  3. 目标模型从实时目录解析最新千问 max：按独立片段识别 `qwen<版本>-max`（大小写不敏感，允许供应商/路径前缀与日期后缀，不误认 `qwen-plus`、`notqwen4-max`、`qwen4-maxi` 或非日期后缀），多版本复用与 DeepSeek 相同的自然版本比较器取最新，不写死带日期型号。推理等级沿用现有映射，省略默认 high。
  4. 升级任务持久记录 `escalation: {fromJobId, fromModel, reason, at}`，原因经现有显示级脱敏与 500 字上限。升级任务的返工与供应商故障切源钉定同一千问型号，只在同型号供应商间切换；旧的没有 `escalation` 标记的 qwen/glm 任务仍按既有规则迁移到 DeepSeek；钉定千问型号下架时返工与切源均明确失败，不静默换型号或回落 DeepSeek。升级任务全部供应商耗尽或返工两轮后仍不达标由主会话接手（同机带跨主机规则时按跨主机规则转标准 `antigravity/gemini-4-neon`），不再换第三个 DSH 模型。
  5. `dsh_pool_status` / `snapshot.recentJobs` 可看到升级来源（fromJobId/fromModel）、原因与结局（任务 status、返工轮数与逐轮记录）；工具说明、系统提示、设置页说明同步“默认固定 DeepSeek + 程序核验的难题升级例外”，文字简短，不新增设置项。两仓共用 `SCHEDULING_THINKING_TIERS` 原文与固定 SHA-256 保持不变。
  6. **发版前补丁（占用判定）**：创建子会话遇不确定传输错误会保留带 `escalation` 标记的 `canceling` 任务，对账成为 `terminal/canceled`；终结器对从未运行的此类任务也会写入一条 `{round:1, thinkingOptionId:null, outcome:"canceled"}` 结算记录供审计，故不得用 `rounds.length` 或文字判断。占用判定以可靠字段为准：`spawning/running/canceling` 一律占用；终态只在有持久交付证据 `firstPromptDelivered===true`（已拿到 create handle／对账找回并绑定子会话／进入 running）、终态 `runtime!==null`，或（旧记录缺字段时）存在 `completed`/`all_exhausted` 或带非空 `thinkingOptionId` 的真实轮次时，才算“千问已真正运行过”。终态且从未绑定子会话、无 runtime、无交付证据（如不确定错误后对账确认没有子会话）不算已升级过，原任务可重试且只建一个；对账期间仍占用拒绝并发；千问跑过后无论完成、失败、取消仍占用，重启后结论不变。
  7. 派单 207-C DSH-05（升级千问程序硬止损）：统一 `maxFollowups(job) = job.escalation ? 2 : 3`，`followupJob` 入口、返回 `limit`、`followup_limit_reached` 用户提示与测试共用同一上限；已升级任务第 3 次 `dsh_followup` 必须被拒且 `limit:2`，文案提示主会话直接接手（带跨主机规则时按规则转标准 Gemini Neon），不改计数/历史、不切模型、不新建子代理；升级标记持久化，重启后仍生效；旧 DeepSeek 任务仍保留 3 次返工上限与原文案，不误伤。
  8. 派单 207-C DSH-06（half-open 探针租约/准入并发）：`#admit` 在 `onAdmitted` 抛错时除释放 admission 外，若本次 `picked.isProbe` 必须立即 `releaseProbe(modelId, params.jobId)`，不得留下幽灵 jobId 占租约 10 分钟；升级 `dispatchJob` 以原任务 `escalation.fromJobId` 的 `#withJobLock` 包围「锁内全量重校验 + #admit」，与 `followupJob` 同用 jobLock → selectionLock 顺序，消除预校验到 onAdmitted 间被并发 followup/重置改变源任务状态的 TOCTOU；锁内重校验失败不 claim 探针。横扫 `#withSelectionLock` 内先占资源再调可抛回调路径仅 `#admit.onAdmitted`，已统一回滚。最坏时序回归须覆盖：half-open 唯一千问候选 + 并发 followup 抢先改回 running → `escalation_rejected(b)`、无新 job、租约已清、源任务完成后的下一次合法升级立即成功并 `isProbe:true`。
- 验证级别：`auto`
- 自动化验证：
  - `tests/model-escalation.test.ts` :: `R65: 默认调度仍锁定最新 DeepSeek，旧 model 入参继续忽略`
  - `tests/model-escalation.test.ts` :: `R65: 最高档正常结束两轮后程序核验放行，新建会话升级到实时目录最新千问 max 并记录来源原因`
  - `tests/model-escalation.test.ts` :: `R65-a: 原任务不存在或不属于当前父会话时拒绝且不创建任务不回落`
  - `tests/model-escalation.test.ts` :: `R65-b: 原任务仍在运行或未结束时拒绝升级`
  - `tests/model-escalation.test.ts` :: `R65-c: 原任务目标不是 DeepSeek 时拒绝升级`
  - `tests/model-escalation.test.ts` :: `R65-d: 非最高档轮次不计，最高档正常结束不足两轮时拒绝`
  - `tests/model-escalation.test.ts` :: `R65-d: 限流、断网、取消、报错轮次不计入最高档正常结束`
  - `tests/model-escalation.test.ts` :: `R65-d: 旧记录缺少逐轮等级与结局时按无法证明拒绝，不猜测`
  - `tests/model-escalation.test.ts` :: `R65-e: 原任务已升级过时拒绝重复请求`
  - `tests/model-escalation.test.ts` :: `R65-e: 并发两次升级只创建一个升级任务`
  - `tests/model-escalation.test.ts` :: `R65: 原因必填且 1～500 字，落盘与近期记录走脱敏与长度限制`
  - `tests/model-escalation.test.ts` :: `R65: 目录没有千问 max 返回 escalation_unavailable 并提示主会话接手，不回落 DeepSeek`
  - `tests/model-escalation.test.ts` :: `R65: 升级任务钉定同一千问型号，返工只调档位不漂移，旧 qwen 任务仍迁移 DeepSeek`
  - `tests/model-escalation.test.ts` :: `R65: 升级任务遇供应商故障先换同一千问型号的其他供应商，全部耗尽交回主会话且不换第三个模型`
  - `tests/model-escalation.test.ts` :: `R65: 钉定的千问型号下架时返工明确失败，切源终态失败不回落 DeepSeek`
  - `tests/model-escalation.test.ts` :: `R65: 重启后仍可升级并钉定千问，旧状态文件兼容且未知字段不丢`
  - `tests/model-escalation.test.ts` :: `R65: dsh_pool_status 近期记录显示升级来源、原因与结局`
  - `tests/model-escalation.test.ts` :: `R65: 工具说明、系统提示与设置说明同步默认 DeepSeek 与程序化升级例外`
  - `tests/model-escalation.test.ts` :: `R65补丁: 不确定传输错误后对账取消且从未运行的升级尝试不占用名额，可再次升级且只建一个`
  - `tests/model-escalation.test.ts` :: `R65补丁: 不确定错误后对账找回已绑定子会话并归档取消的千问任务仍算已运行过`
  - `tests/model-escalation.test.ts` :: `R65补丁: 千问真正运行过（完成、失败或取消）后仍算已升级，不得再次升级`
  - `tests/model-escalation.test.ts` :: `R65补丁: 重启后从未运行的取消尝试仍可升级，千问已运行后取消仍被拒的结论不变`
  - `tests/qwen-max-model-name.test.ts` :: `R65: qwen<版本>-max 型号识别正例（大小写、供应商路径前缀、日期后缀）`
  - `tests/qwen-max-model-name.test.ts` :: `R65: qwen<版本>-max 型号识别反例（qwen-plus、notqwen4-max、qwen4-maxi、非日期后缀）`
  - `tests/qwen-max-model-name.test.ts` :: `R65: 千问 max 多版本复用 DeepSeek 比较器取最新且与目录顺序无关`
  - `tests/ui-e2e/verify-ui.mjs` :: `派单 141：真实浏览器桌面选择调度模型→保存→重开保留，只列 DeepSeek 与自动`
  - `tests/model-escalation.test.ts` :: `DSH-05: escalated qianwen job hard-stops at two followups — third is rejected with limit 2 and handoff wording, and stays rejected after restart`
  - `tests/model-escalation.test.ts` :: `DSH-05 regression: old DeepSeek jobs still keep the three-followup limit`
  - `tests/model-escalation.test.ts` :: `DSH-06: half-open escalation probe lease is rolled back when a concurrent followup makes the source non-terminal — worst-case interleaving`
  - `tests/model-escalation.test.ts` :: `DSH-06: onAdmitted throwing after a half-open probe claim releases the probe lease and admissions slot`

### REQ-15：v0.9.14 R106 终审问题修复（D1～D7）
- 状态：`active`
- 来源：用户原始指令（派单 240-O / R106，2026-12-25）：按 v0.9.13 终审逐项修复 D1～D7，目标版本 v0.9.14。
- 原始需求：在不触碰并行会话文件（`server/managed-provider.ts`、`server/dsh-launcher.ts`、`shared/private-text-redaction.ts`）的前提下，逐项修复密钥跨源泄漏、错误正文脱敏截断顺序与读取上限、非法请求头校验与熔断误判/定时器残留、YAML 默认 stderr 输出、对账恢复推理等级丢失、升级旧尝试被 followup 复活，以及设置说明/文档口径；每项先红后绿，D1/D3 具备真实无头浏览器用例，并同步需求与测试绑定。
- 验收场景与真实宿主契约：
  1. **D1 密钥/环境变量绑定跨源保护**：`sameUrlOrigin`（协议+主机+端口，默认端口归一）是 API Key、`apiKeyEnv` 与敏感请求头复用的唯一判断。编辑供应商时地址跨源、原存有密钥且本次既未填写新密钥也未选择清除，服务端在零落盘（providers.json/secrets.json 字节不变、内存不变）前拒绝并提示“修改服务器地址后请重新填写 API Key，或选择清除后再保存”；同源仅改路径/查询仍沿用旧密钥；同时修改 ID 与地址同样受约束；显式填写新密钥或 `clearApiKey` 允许跨源并正确迁移/删除旧密钥。`apiKeyEnv` 作为表单明示填写的环境变量名，编辑器提供可见输入框；跨源原样带回旧变量名时拒绝并指明变量名，要求用户在本表单中重新填写确认（`confirmApiKeyEnv` 仅在草稿内实际编辑后携带）或清空该字段；同源改路径无需重新确认。导入（本机 `~/.dsh` 与 JSON/外部包）与测试连通性、获取模型入口一律不得把旧密钥或旧环境变量绑定带到新 origin；本机导入跨源同变量名同样剥离并计数，显式新密钥允许。真实浏览器编辑态在地址跨源后不再出现“留空则沿用”/“留空保持原密钥不变”，拒绝文案真实渲染可见且磁盘不变。
  2. **D2 错误正文脱敏先于截断并有界读取**：模型目录/连通性 HTTP 错误正文先对完整正文脱敏再按 240 字上限截断，截断边界不得残留已知密钥或通用密钥片段；错误正文读取有明确上限，达到上限边界（包括密钥被读取上限切断）同样不得残留密钥片段；正常成功响应仍受 8MB 总体限制并保持现有错误摘要、HTML 标题清理与重试语义。
  3. **D3 请求头按 Node 规则统一校验**：共享层按 Node `validateHeaderName`/`validateHeaderValue` 实际规则（合法 HTTP token 名称；值仅允许 tab、0x20–0x7E、0x80–0xFF）校验自定义请求头。保存与导入（含 JSON 导入、本机 `~/.dsh` 导入、显式新密钥/清除等所有入口）拒绝非法名称或值并指出具体请求头，零落盘；真实浏览器编辑器即时显示并拒绝保存，存在像素可见的具体请求头错误且存储不变。旧数据已含非法头时仍可读取，但上游代理与模型目录/测试入口在发请求前给出配置错误（`invalid_upstream_config`），不计入熔断/不把错误归因为上游 502 `supplier_unavailable`；`openProxiedHttpRequest` 与 `executeSingleModelsFetch` 的同步异常路径清理连接/总体定时器、dispose 监听与 abort 监听，不得残留定时器。
  4. **D4 YAML 解析统一静默**：`server/dsh-patch.ts` 与 `server/dsh-sync.ts` 全部 `yaml` 解析入口关闭库的默认日志/stderr（含仅含警告的未知指令文档）；解析错误与需要提示的警告只输出脱敏后的类别（错误码）与行列，不输出含源码行的原始消息/指令内容；解析语义（错误时按原逻辑失败/跳过、正常文档返回值）保持不变。
  5. **D5 推理等级随尝试持久化并在恢复时还原**：每次尝试的实际推理等级（解析后的档位；明确不支持推理为 null）随 `AttemptSpec` 落盘；重启后由对账或早到回合从 spawning 恢复为 running 时，运行时绑定还原该尝试的实际等级，终结轮次记录真实档位，最高档两轮正常结束后的合法升级不再被误拒；后续返工/切源尝试同样持久化实际档位。旧状态文件缺少该字段时运行时等级如实标为未知（不猜测最高档或任何默认档）；未知等级的已完成轮次不计入最高档正常结束轮数，升级核验拒绝并说明无法证明；从未运行任务的合成结算记录保持原形状兼容。
  6. **D6 被替换的升级旧尝试持久拒绝 followup**：升级重试创建新任务时，将同一原任务下从未运行的旧升级尝试持久标记 `replacedBy=<新任务ID>`（随新任务落盘；新任务明确创建失败被移除时回滚标记，后续再次重试改指向最新任务）；`dsh_followup` 对被替换旧任务明确拒绝并返回新任务 ID，提示改用新任务，不创建/复活子会话；重启后标记与拒绝结论保持有效。
  7. **D7 文案口径更正**：设置屏顶部说明与“模型与推理决策”行改为与真实行为一致（程序固定 DeepSeek，AI 只按任务复杂度选择推理等级；高难度经程序核验升级千问 max，模型不由主会话自由选型）；REQUIREMENTS 头部更新到 v0.9.14 并保留历史条目；`windows` 用量说明澄清为 `UsageReport.windows` 字段在所有平台恒为 `[]`（供应商不提供数值余量，不是 Windows 平台限制）；OVERVIEW 版本说明新增 v0.9.14 当前版本条目并更正遗留版本口径，历史条目保留；package/package-lock/version.ts/paseo-plugin.json 对齐 0.9.14。
  8. **r2 必修-01 本机 `~/.dsh` 导入密钥来源区分**：`importSuppliersFromLocalDsh` 对 `apiKeyEnv` 自动解析出的密钥标注来源（`envDerivedSecretIds`），真实 `importFromLocalDsh` 入口透传至 `SupplierStore.importSuppliers`；命中同 ID、跨 origin 且剥离同名旧 `apiKeyEnv` 绑定（Windows 环境变量名大小写不敏感）时，同步丢弃由该旧绑定解析出的 secret，既不写 `nextSecrets[id]` 也不写入 `secrets.json`，路由不含 `apiKey`；显式明文新密钥、同源或非同名新绑定行为不变。
  9. **r2 建议-01 API Key 头值校验与历史坏 key 配置错误隔离**：保存供应商（新增/编辑）与导入（`importSuppliers`、JSON/本机导入）校验 API Key 为共享层合法 HTTP 头值字符（拒绝 CR/LF/控制字符/非 Latin-1），错误点名 API Key/供应商且不回显密钥、零落盘；历史持久化的非法 key 仍可容错加载，但上游代理在调用传输前校验包含注入 `Authorization: Bearer ...` 在内的最终出站头，返回 400 `invalid_upstream_config`、`failureKind:"none"`、不访问上游、不记 502 `supplier_unavailable`、不误熔断；模型目录/测试入口同样在传输前隔离。
  10. **r2 建议-02 YAML `doc.toJS()` 异常安全映射**：`parseYamlSilently` 以 `try/catch` 包裹 `doc.toJS()`；前向/未解析别名映射为固定 `YAML_ALIAS_UNRESOLVED`，别名预算超限、递归/循环别名转换及其他转换异常映射为固定 `YAML_TOJS_ERROR`，仅含固定错误码与可得行列，绝不透出原始别名文本、英文异常消息或 cause；正常文档与脱敏警告语义不变。
  11. **r2 可选-01 截断边界完整已知密钥先精确替换**：`sanitizeTruncatedErrorBody` 在剥离尾部 token 前先对完整已知密钥做精确替换（含 `:`、空格等分隔符的 `part1:part2secret`、`Basic dXNlcjpwYXNz` 恰落读取上限时也不残留前缀），再执行部分已知密钥后缀与尾 token 清理；未截断正文保持原样交由正常脱敏。
  12. **r3 修复引入-01 零哨兵确定性单遍扫描**：`sanitizeTruncatedErrorBody` 彻底移除中间哨兵与 `while` 试探循环；对去重并按长度降序排列的完整已知密钥，在原文游标处匹配最长完整密钥后直接向输出追加字面量 `[REDACTED]` 并前进 `secret.length`，永不重扫已输出占位符，必然有限步终止；已知密钥为 `REDACTED`、`[REDACTED]`、`DACT`、`[RED` 等占位符子串或含 `:`/空格分隔符且恰落读取上限时均毫秒级返回并保持尾 token 剥离行为；真实 `fetchUpstreamModels` 对回环上游 >16KB HTTP 413 正文在 `apiKey` 为 `REDACTED` / `[REDACTED]` 时短超时内正常拒绝不挂起。
- 验证级别：`auto`
- 自动化验证：
  - `tests/review-106-d1.test.ts` :: `240-O R106 D1: cross-origin save with a blank API key is rejected with the exact prompt and persists nothing`
  - `tests/review-106-d1.test.ts` :: `240-O R106 D1: same-origin path change still reuses the stored API key; cross-origin accepts a new key or explicit clear`
  - `tests/review-106-d1.test.ts` :: `240-O R106 D1: renaming the supplier id together with a cross-origin address cannot carry the old key`
  - `tests/review-106-d1.test.ts` :: `240-O R106 D1: apiKeyEnv must be explicitly re-confirmed on cross-origin save, while same-origin path changes keep it`
  - `tests/review-106-d1.test.ts` :: `240-O R106 D1: local and external imports never carry a stored key or env binding to a new origin`
  - `tests/supplier-header-redaction.test.ts` :: `240-O R106 D1: cross-origin save without placeholders still requires a new API Key or explicit clear (old keep-on-blank assertion updated)`
  - `tests/ui-e2e/verify-ui.mjs` :: `240-O R106 D1：跨源改地址后密钥留空被拒，界面不再显示留空沿用，拒绝保存且磁盘不变`
  - `tests/review-106-d2.test.ts` :: `240-O R106 D2: summarizeHttpErrorBody redacts the complete body before the 240-char cap (plain and extra-secret boundaries)`
  - `tests/review-106-d2.test.ts` :: `240-O R106 D2: oversized HTTP error bodies are read only up to the explicit error cap and still summarized`
  - `tests/review-106-d2.test.ts` :: `240-O R106 D2: truncated error-body boundary never keeps a partial known secret or cut token fragment`
  - `tests/review-106-d3.test.ts` :: `240-O R106 D3: shared header validation matches Node's actual header name and value rules`
  - `tests/review-106-d3.test.ts` :: `240-O R106 D3: save and every import entry reject invalid header names/values naming the header and writing nothing`
  - `tests/review-106-d3.test.ts` :: `240-O R106 D3: legacy persisted invalid headers still load, but upstream proxy reports a configuration error without any upstream call or breaker trip`
  - `tests/review-106-d3.test.ts` :: `240-O R106 D3: openProxiedHttpRequest clears its connect timer when request setup throws synchronously`
  - `tests/review-106-d3.test.ts` :: `240-O R106 D3: fetchUpstreamModels rejects invalid stored/request headers before any transport and leaves no timers behind`
  - `tests/ui-e2e/verify-ui.mjs` :: `240-O R106 D3：真实浏览器保存非法请求头被拒并指出具体请求头，编辑器保留且存储不变`
  - `tests/review-106-d4.test.ts` :: `240-O R106 D4: dsh-patch YAML warnings never hit default stderr and only log a sanitized category with line/column`
  - `tests/review-106-d4.test.ts` :: `240-O R106 D4: dsh-patch YAML parse errors log only the error category and line/column, not source excerpts`
  - `tests/review-106-d4.test.ts` :: `240-O R106 D4: dsh-sync import and export YAML parsing entries stay silent on default output and sanitize warnings`
  - `tests/review-106-d5.test.ts` :: `240-O R106 D5: per-attempt actual thinking level is persisted and restored by reconcile after restart, so two max rounds still allow escalation`
  - `tests/review-106-d5.test.ts` :: `240-O R106 D5: an early turn binding a persisted spawning attempt restores the actual max level instead of recording null`
  - `tests/review-106-d5.test.ts` :: `240-O R106 D5: legacy attempts without a persisted level are recorded as unknown and never counted as the highest tier`
  - `tests/review-106-d6.test.ts` :: `240-O R106 D6: a never-run escalation attempt replaced by a successful retry is persistently marked replacedBy and followup is rejected naming the new task even after restart`
  - `tests/review-106-d6.test.ts` :: `240-O R106 D6: a definite retry failure that is removed rolls back the replacedBy marker so the old audit record is not left pointing at a missing task`
  - `tests/review-106-d7.test.ts` :: `240-O R106 D7: target version v0.9.14 is aligned across package, lockfile, runtime version and plugin manifest`
  - `tests/review-106-d7.test.ts` :: `240-O R106 D7: REQUIREMENTS header reflects v0.9.14 while historical records are preserved and the usage windows note is platform-accurate`
  - `tests/review-106-d7.test.ts` :: `240-O R106 D7: OVERVIEW current version notes add v0.9.14, clarify the historical v0.9.13/R76 entry, and keep older entries`
  - `tests/settings-screen.test.ts` :: `top description is a single sentence and the master switch keeps its contract`
  - `tests/settings-screen.test.ts` :: `strategy section renders auto-decision policy row and hides all manual model/thinking controls`
  - `tests/review-106-r2-d1.test.ts` :: `240-O-r2 必修-01: real importFromLocalDsh cross-origin import drops the env-resolved secret when stripping the same-name apiKeyEnv binding`
  - `tests/review-106-r2-d1.test.ts` :: `240-O-r2 必修-01: Windows env-name comparison is case-insensitive so differently cased same binding is still stripped with its secret`
  - `tests/review-106-r2-s1.test.ts` :: `240-O-r2 建议-01: save and imports reject API keys with CR/LF/control/non-Latin-1 characters, persist nothing, and name the API Key without echoing it`
  - `tests/review-106-r2-s1.test.ts` :: `240-O-r2 建议-01: legacy persisted invalid API key loads tolerantly but proxy and models fetch isolate it as invalid_upstream_config with failureKind none (never 502/breaker)`
  - `tests/review-106-r2-d4alias.test.ts` :: `240-O-r2 建议-02: forward/unresolved aliases throw SanitizedYamlParseError with fixed YAML_ALIAS_UNRESOLVED and never leak the alias text`
  - `tests/review-106-r2-d4alias.test.ts` :: `240-O-r2 建议-02: alias-budget and recursive alias conversion failures map to fixed YAML_TOJS_ERROR without raw English/alias leakage`
  - `tests/review-106-r2-d2.test.ts` :: `240-O-r2 可选-01: complete delimiter-bearing known secrets ending exactly at the read limit are replaced before trailing-token trimming`
  - `tests/review-106-r2-d2.test.ts` :: `240-O-r3 修复引入-01: direct sanitizeTruncatedErrorBody terminates for REDACTED/[REDACTED]/DACT/[RED and delimiter-bearing secrets`
  - `tests/review-106-r2-d2.test.ts` :: `240-O-r3 修复引入-01: real fetchUpstreamModels against a >16KB HTTP 413 terminates quickly with apiKey REDACTED and [REDACTED]`

## 非目标与显式取舍

- **DSH-01 显式架构取舍（派单 134-C 文档化，维持现设计）**：托管模式坚持「零空闲子进程」deferred connect——connect() 不预热 base，闭源 `dsh` 子进程仅在首次 session.open 时按需启动。实测重载后首开 ~25s 中 base connect 占 78%（19.65s，外部 dsh CLI 进程启动主导，插件侧串行开销仅 ~0.5s），热开 ~5s。可经 connect 后背景预热 ensureInner 把首开降至 ~5s，但代价是每次重载即使不开会话也常驻一个 dsh 连接进程——与零空闲子进程设计冲突，用户取舍为**有意保留按需启动，不加后台预热**（audit-133-g1 DSH-01 可选优化结论）。
- **DSH-03 上游 SDK 边界（派单 207-C 诚实记录，不绕过）**：真实 `@getpaseo/plugin@0.22.4` 的 `runAcpProvider.connect` 先启动一次 `AcpRuntime.start` 做能力探针并保留 `warmProbe`；首个真实 `session.open` 先 `discardWarmProbe()` 再重新 `AcpRuntime.start` + initialize + open，即一次冷首开串行启动两次 dsh 进程（公司-笔记本实测冷首开 30.4–40.5s 的时间形状与两阶段各 60s 的合法上限一致，未做 CPU profile 不精确归因毫秒）。这属于上游 SDK 探针后丢弃再启的架构成本，不是插件泄漏或孤儿；用户已明确选择「零空闲进程、不加后台预热」，故不绕过 SDK 私有内部、不保留探针进程，也不以放宽超时伪装解决吞吐。已按 DSH-04 让插件总预算覆盖两阶段合法上限；若上游未来公开「跳过连接探针/复用探针承载首会话」路径，再评估削减重复启动并重校预算。
- 有意不实现 `installation.update`：3 台 Windows 安装布局不同，代执行升级会切断运行中 DSH 会话（含编排自身），用户已批准（派单 44-Y / 50-G2 排除清单）。
- 不伪造数值剩余额度/进度条（供应商接口无数值余量），用量面板报告中的 `windows` 字段在所有平台恒为 `[]`（并非 Windows 平台不可用）。
- 不向 DSH worker/背景/嵌套子会话注入编排 prompt；仅用户面根会话注入。
- 除用户显式手动导出外，不改写用户 `~/.dsh` 配置/凭据。

## 需求变更记录

- `2026-12-24`（派单 228-C：228-M 母版精准同步、PEM 私钥整块脱敏与 SDK 诊断日志默认 `mode:"all"` 回归；基线 dev v0.9.12 `64c1a40`，仅普通推送 `origin dev`、版本保持 0.9.12、不改 main/tag、不跑 release、不装载插件、不删文件）：仅以 `node scripts/sync-gates.mjs --apply --repos remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator` 精准同步三仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `13a1fb26…`）、487 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a494b1f3…`）与共享 `server/local-daemon-connection.ts`（SHA-256 `c779a7e2…`）逐字节对齐 228-M 母版；**当前向量计数 487 条**（原 475 条 + 12 条 `d228m-*`），历史条目数字保持原样。228-M：PEM 私钥闭合块连头尾与 <32 字短末行整体替换为单个凭据占位符（log-sanitize `[REDACTED]`、连接漏斗/SDK logger `<REDACTED>`），未闭合截断态 fail-closed，证书/公钥不误伤；`createSanitizedSdkLogger` 默认 `pathMode:"all"` 隐藏非主目录 POSIX/Windows/自定义盘符/UNC 绝对路径（主目录 `~`、普通诊断可读、凭据含 PEM/邮箱/截断/节流保留，默认真实 800 字上限不变），导出 `redactAndCapLog` 默认 `mode:"home"` 不变。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 228-M 强回归：合成假 PEM 闭合短末行/未闭合截断经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=2000）/`redactAndCapLog` 与真实默认共享 SDK logger（默认 console sink）精确断言并幂等；共享 SDK logger 对象值预脱敏+msg 原文终脱敏均隐藏 home、/etc、/opt、/var、`C:\ProgramData`、`D:\CorpSecrets`、UNC 合成路径并保留普通诊断；旧副本红基线 8/10（新增 2 条全红）→ 同步后定向 10/10 绿。`tests/path-redaction-vectors.test.ts` 针对新增 390 字 `d228m-pem-public-keys-preserved` 超过日志出口默认 cap=200：改为先以大 cap 核验完整脱敏日志保留全部 mustContain 原文，再断言默认输出严格等于其 200 字截断视图，短向量与全部安全断言不变；既有测试期望零变更（仅测试适配）。REQ-11 新增验收项 15 与两条绑定，`OVERVIEW.md` Version notes Unreleased 同步；全套门禁经 `suite-lock.mjs` 串行执行通过；证据日志见 `artifacts/self-check-204/fix-228c/`（不入 Git）。

- `2026-12-24`（派单 224-C：224-M 正式母版续同步与默认遮蔽收紧回归；基线 dev v0.9.12 `cc8ba5e`，仅普通推送 `origin dev`、版本保持 0.9.12、不改 main/tag、不跑 release、不装机）：经 `node scripts/sync-gates.mjs --apply --repos session-workbench,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator,paseo-island-reporter` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 `tests/fixtures/path-redaction-vectors.json`（475 条，SHA-256 `728c3557…`）与 224-M 正式母版逐字节一致；**当前向量计数 475 条**（原 444 条 + 31 条 `d224-*`），历史条目数字保持原样；共享 `server/local-daemon-connection.ts` 未产生字节变化，默认共享 SDK logger 800 字默认上限不变。224-M 邮箱脱敏默认遮蔽、仅保留三类整域名例外（80 项未委派资源扩展名、数字密度资源名、预发布标识受限的完整版本号）并新增 `emailPlaceholder` 回调（本仓日志出口未使用回调，仍为默认 `[邮箱已隐藏]`）。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 224-M 强回归（只在同步后的母版上验证，未另测旧副本红基线）：经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 与真实默认共享 SDK logger（默认 console sink）精确断言并幂等，收紧侧覆盖混写 IDN、版本前缀真实 TLD、`dev`/`next`/`zip` 等非词表真实 TLD 与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮蔽并保留外部标点/词缀/正文；放宽侧回归锁定完整版本、资源扩展名、数字密度资源名、非地址令牌与非邮箱形态原样。既有测试期望零变更；REQ-11 新增验收项 14 与两条绑定，`OVERVIEW.md` Version notes 的 Unreleased 同步；全套门禁经 `suite-lock.mjs` 串行执行通过；证据日志见 `artifacts/self-check-204/fix-224c/`（不入 Git）。

- `2026-12-24`（派单 220-B 阶段二：220-M 定稿母版同步与五类边界回归；基线 dev v0.9.12 `15c4b0a` + 阶段一补充改动，仅普通推送 `origin dev`、版本保持 0.9.12、不改 main/tag、不跑 release、不装机）：经 `sync-gates --apply --repos`（仅五仓）同步定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）、444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）与共享模板 `server/local-daemon-connection.ts`；**当前向量计数 444 条**，215/217/218 历史条目数字保持原样；默认 SDK logger 仍为真实默认 800，运行时代码除母版同步外零改动。`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 220-M 强回归（旧副本红基线 4/6 → 同步后定向 6/6 绿），经 `redactLogSecrets`/`sanitizeLogText`（默认与 cap=200）/`redactAndCapLog` 与真实默认共享 SDK logger 精确断言并幂等：`"alice@example.com"@example.org` 整封遮为 `[邮箱已隐藏]`；`user@[192.168.1.1]` 整封遮蔽；`alice@example.网站优化` → `[邮箱已隐藏]优化` 保留「优化」；`alice@example.mov` 遮蔽；`clip@2x.mov` 原样保留。REQ-11 新增验收项 13 与两条绑定；全套门禁经 `suite-lock.mjs` 串行执行通过；证据 `artifacts/self-check-204/fix-220b/stage2/`（不入 Git）。
- `2026-12-24`（派单 220-B 阶段一：219-Z1-03/05/06 同类清理与口径更正，基线 dev v0.9.12 `15c4b0a`，仅推 `origin dev` 前阶段一本地改测，版本保持 0.9.12，不提交/不推送/不跑全套门禁，运行时代码与默认值零改动）：①**219-Z1-06**：REQ-11 第 11 条与本记录下方 215-B 条目中默认共享 `createSanitizedSdkLogger()` 的上限由误写「≤200 字」更正为真实默认 800 字（共享母版 `SDK_LOG_DEFAULT_MAX_LENGTH = 800`，`LocalDaemonClient` 构造默认注入不传 `maxLength`；200 字是 reporter 等显式注入的配置，不是默认值）。`tests/fix-215b-sdk-logger-email.test.ts` 的默认 logger 断言由 `line.length <= 200` 及「200-char cap」消息更正为默认真实 800 字上限，并新增 REQ-11 第 12 条与测试绑定：无邮箱超长正文 `notify ` 加 400 个 `word ` 重复时整行恰为 800 并以 `…[truncated]` 收尾；派单补充修订为让 `alice@example.com` 横跨 800 字截断边界，扫描前缀长度 keep=2..15（截断点依次落在本地部内部、@、域名标签/点/TLD 首字母之间），逐个断言整行恰 800、以截断标记收尾、对应原始邮箱前缀片段（`al` 至 `alice@example.c`）绝不残留、keep≥6 不残留 @、keep≥7 含完整 `[邮箱已隐藏]` 占位。负向验证仅在日志目录副本把默认 logger 改为先按 `bodyBudget - 标记长度` 截断原始正文再脱敏，仓库运行时/默认值零改动；结果 exit 1、4 条中仅 220-B 用例红（3 pass/1 fail），首处 keep=2 本地部残留 `al`，独立负向探针确认 keep=2..15 共 14/14 残留（`dsh-220b-negative-truncate-first-fails.log`、`dsh-220b-negative-truncate-first-offsets.txt`）。独立只读探针 `artifacts/self-check-204/fix-220b/dsh-sdk-logger-default-cap-probe.log` 实测默认输出长度 800、末尾 `…[truncated]`；修复后定向 `node --test --no-warnings --experimental-test-module-mocks tests/fix-215b-sdk-logger-email.test.ts` 4/4 绿（原 3 条 + 新增 1 条），运行前后 `%TEMP%` 仓库夹具新增 0；未改 `server/local-daemon.ts`、`server/local-daemon-connection.ts` 或任何运行时默认值。②**219-Z1-05**：按 `HEAD^` 原文把 `OVERVIEW.md` 派单 215-B 条、本文件 REQ-11 第 10 条与本记录下方派单 215-B 条目的向量数由 353 恢复为当时真实的 292；218-B/217-M 历史条目保持 353（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）。③**219-Z1-03 同类横扫**：`tests/dsh-probe-leak-regression.test.ts` 的 `rmWithRetry` 原在重试耗尽/非瞬态错误时 `return` 吞掉（注释 best-effort never fail），改为抛出令用例失败，其 4 处 `mkdtemp`（`dsh-j2-regress-*`、`dsh-j2-probe-load-*`、`dsh-j2-mixed-load-new-*`、`dsh-j2-merge-contract-*`）均由 `finally` 等待 `rmWithRetry`；定向 10/10 绿、运行前后 `%TEMP%` 快照新增 0。`tests/managed-provider.invariants.test.ts` 的 `runScenario` 根夹具 `rm` 去掉 `.catch(() => undefined)`，清理失败从 `finally` 抛出令测试失败；并设 `maxRetries:5,retryDelay:200` 吸收 Windows 瞬时占用（重试耗尽仍抛出）。`INV_SEED=1` 定向冒烟 2/2 绿、新增 0（全量 500 seeds 未在阶段一重跑）。`tests/ui-e2e/verify-ui.mjs` 保留有界收尾故障隔离，但 `dsh-ui-e2e-*` 根目录清理失败时置 `process.exitCode=1`（`rm` 设 `maxRetries:5,retryDelay:200` 吸收 Windows 瞬时占用，重试耗尽仍记失败）；真实浏览器定向 `node --experimental-strip-types tests/ui-e2e/verify-ui.mjs` 18/18 PASS、仓库自建临时夹具新增 0（Playwright 自身运行期目录 2 个已按本次快照差异精确清理）。其余含 `mkdtemp`/`tmpdir()` 的测试与脚本均等待自清理；本仓测试无有意保留的 `%TEMP%` 证据目录。开局前已存在、非本次创建的历史残留（7 个 `dsh-j2-regress-*`、1 个 `dsh-launcher-flood-*`、1 个 `dsh-resume-e2e-img-*`）未删除，当前源码对应清理路径已逐一复核。④**需求档案结构**：REQ-11 第 11、12 条编号验收项移回验收场景列表末尾（`- 验证级别` 之前），218-B 变更记录移回 `## 需求变更记录` 标题之后；只移动整行、不改写任何行内容，移动前后每文件物理行排序多重集完全相等。阶段一证据见 `artifacts/self-check-204/fix-220b/`（不入 Git）。
- `2026-12-24`（派单 218-B，阶段二终轮收敛 B 批，基线 dev v0.9.12 `916d77b`，仅推 `origin dev`、版本保持 `0.9.12`、不改 main/tag/不跑 release/不装机）：经 `node scripts/sync-gates.mjs --apply --repos dsh-orchestrator` 续同步 217-M 共享脱敏母版（SHA-256 `dbf9a776…`）与 353 条向量；`tests/fix-215b-sdk-logger-email.test.ts` 追加两条 218-B 强回归锁定默认共享 SDK logger 默认 console sink 与 `redactLogSecrets`/`sanitizeLogText`/`redactAndCapLog` 对连字符后缀、IDN TLD、atext 特殊字符、带引号 local-part 的精确遮蔽与 CJK TLD 尾词「失败」保留，以及 `icon@2x.webp`/`left-pad@1.3.0-rc` 不误伤。先红后绿与全套门禁日志见 `artifacts/self-check-204/fix-218b/`（不入 Git）。

- `2026-12-24`（派单 215-B，EMAIL-01 / Z2-211-01/02/06，基线 dev v0.9.12 `40b1b31`，仅推 `origin dev`、版本保持 `0.9.12`）：经 `sync-gates --apply --repos dsh-orchestrator` 同步 213-M 共享脱敏母版/292 条向量与共享 `server/local-daemon-connection.ts`；新增 `tests/fix-215b-sdk-logger-email.test.ts` 经真实 `LocalDaemonClient.connect()` 取回默认 `createSanitizedSdkLogger()`，经默认 console sink 扫描 0–220 字前缀 221 例零明文/片段泄漏并保留 `SMTP rejected [邮箱已隐藏].` 原因。旧共享母版上默认 sink 221/221 泄漏（含最小样本整封原样），修后 221/221 清洁。先红后绿与全套门禁证据见 `artifacts/self-check-204/fix-215b/`（不入 Git）。
- `2026-12-23`（派单 207-C C 组，基线 dev `7a67d34` / v0.9.12，仅推 dev 不发版；版本号/tag/main 不动、不装机）：① DSH-01/X-01：`package.json` `@getpaseo/client`（deps）与 `@getpaseo/plugin`（dev）0.22.3→0.22.4，`npm install` 更新锁文件（仅 `@getpaseo/{client,plugin,protocol,relay}` 版本/resolved/integrity 变化，根 deps 仍仅 client/ws/yaml，测试与废弃依赖未进入 dependencies），node_modules 对齐 0.22.4；`paseo-plugin.json.requirements.paseo` `>=0.22.2`→`>=0.22.4`；`sync-gates --apply --repos dsh-orchestrator` 同步最新门禁与 `local-daemon-connection.ts`（含 `createSanitizedSdkLogger`）；OVERVIEW 现时态 SDK/底线同步并新增 `### Unreleased`。② DSH-02：`dsh-version.ts` 新增 `buildDshUpgradeCommand(target)`/`DSH_NPM_PACKAGE`/`DSH_ALLOW_SCRIPTS`，`checkDshUpdates` 用命中 `decision.candidate` 生成 `npm i -g @deepseek-ai/dsh@<candidate> --allow-scripts=...`，保留会打断会话/不代执行；rc.4+latest rc.4+next rc.5 提示 rc.5 而非 `@latest`，稳定 latest 回归指向稳定候选；旧兼容最低版本 `DSH_UPGRADE_COMMAND` 保留。③ DSH-03：不绕过上游 `runAcpProvider` 探针后 `discardWarmProbe` 的重复启动，用户零空闲/不预热取舍不变，已在 OVERVIEW/REQUIREMENTS 非目标如实记录上游边界。④ DSH-04：新增导出 `MANAGED_DSH_INITIALIZE_PHASE_COUNT=2`、`MANAGED_DSH_OPEN_SETUP_ALLOWANCE_MS=45_000`、`MANAGED_DSH_OPEN_SETUP_TIMEOUT_MS=165_000`；默认 open 预算按 `2×startupTimeoutMs+45_000` 覆盖 SDK 两阶段串行 initialize 与有界 setup（close-wait≤30s/proxy/patch），显式注入仍生效，shared base connect 仍用完整自身 SDK 超时不被发起者剩余预算缩短。⑤ DSH-05：`maxFollowups(job)=job.escalation?2:3` 同源用于入口/limit/文案；升级千问第 3 次返工拒 `limit:2` 并提示主会话/Gemini Neon，不改状态不切模型；旧 DeepSeek 保留 3 次；重启持久生效。⑥ DSH-06：`#admit` catch 在 `picked.isProbe` 时立即 `releaseProbe`；升级 dispatch 以原 `fromJobId` `#withJobLock` 包住锁内全量重校验+#admit（jobLock→selectionLock 同序），消除源任务预校验后被并发 followup 改 running 的 TOCTOU；横扫 `#withSelectionLock` 可抛回调仅 onAdmitted 已回滚。⑦ DSH-07：`LocalDaemonClient` 构造 `createSanitizedSdkLogger`（可注入）、`#openClient` 传 `logger`、连接成功/恢复/connected 快路径 `reset()`；`withPaseoApi` 不再向 `createPaseoApi` 传可提前中止 signal（回调仍得 signal），显式 `api.dispose()`→`client.close()`。先红后绿证据落盘 `artifacts/self-check-204/fix-207c/`（不入 Git）：旧生产代码上 `dsh-red-dsh-installation.test.log`（rc.5 误提示 `@latest`）、`dsh-red-managed-provider-open-budget.test.log`（两阶段合计 > 旧 300ms 注入单阶段预算导致 `waitFor` 超时）、`dsh-red-model-escalation.test.log`（第 3 次升级返工仍 dispatched；half-open 租约未清；onAdmitted 抛错租约未清）、`dsh-red-fix-207c-sdk-logger.test.log`（无 logger/共享工厂缺失/createPaseoApi 收到可中止 signal）均红；修复后定向 typecheck exit0、dsh-installation 22/22、managed-provider-open-budget 5/5、model-escalation 26/26、fix-207c-sdk-logger 3/3、local-daemon 8/8 绿；全量门禁最终结果见派单报告。仅改上述实现/测试/文档与同步门禁产物，版本保持 0.9.12，不 push main/tag、不装机。
- `2026-12-23`（派单166发版前补丁，dsh-orchestrator v0.9.12 前）：核对 `#terminateJob` 对不确定传输错误路径的实际落盘——`canceling` 对账无子会话时终结为 `terminal/canceled`、`runtime:null`，`rounds` 仍写一条 `{round:1,thinkingOptionId:null,outcome:"canceled"}`（创建阶段失败的合成结算记录，供审计，不代表运行过）。原 `#hasEscalationFrom` 只看 `escalation.fromJobId` 导致此类从未绑定/从未运行的尝试永久占用名额。修复：① `ManagedJob` 新增可选持久可靠证据 `firstPromptDelivered`（仅 create 返回 handle 的 dispatch 成功、`#applyRunning` 进入 running、对账 spawning 找回或 canceling 已绑定/找回子会话时置 true，同状态落盘；旧文件缺失保持缺失），`sanitizeJob`/`KNOWN_JOB_KEYS` 兼容保留。② `#hasEscalationFrom` 改经 `#escalationAttemptOccupies`：非终态（spawning/running/canceling）一律占用；终态仅 `firstPromptDelivered===true` 或 `runtime!==null` 或旧记录含 completed/all_exhausted/非空档位真实轮次才占用；合成 null/canceled 或 null/failed 的从未运行记录不占用。③ 完成后可再次升级并只建出一个新千问任务；对账期间仍被拒；找回已绑定子会话后归档取消仍占用；千问真正运行后完成/失败/取消均占用且不得再次升级；重启后两类结论相同。新增 4 条测试（22 项中旧实现 3 红：主场景重试与重启重试均被误拒 `missingConditions:["e"]`、找回子会话未持久交付证据；修复后 22/22 绿），详见 `artifacts/self-check-133/fix-166/dsh-gap/`（不入 Git）。
- `2026-12-23`（派单 166 / R65，基线 dev `b605563` / v0.9.11，仅推功能分支不发版）：新增 REQ-14 默认 DeepSeek 与程序核验升级链。① `dsh_dispatch` 新增可选 `escalateFromJobId` / `escalationReason`（传前者时后者必填 1～500 字），仍不暴露 `model`；程序逐条核验 a 原任务存在且同父会话、b 已结束不在运行、c 原目标 DeepSeek、d 在该模型实时声明最高档正常结束至少两轮、e 未曾升级（含并发互斥），任一缺失返回 `escalation_rejected` 并列出缺项，不建任务不回落 DeepSeek；目录无千问 max 返回 `escalation_unavailable` 并提示主会话接手。② 任务记录新增最小持久字段 `rounds`（逐轮实际推理等级与结局）与 `escalation: {fromJobId, fromModel, reason, at}`；旧记录缺 `rounds` 按“无法证明”拒绝不猜测；状态编解码兼容旧文件并保留未知字段。③ `shared/suppliers.ts` 新增 `isQwenMaxModelName`（独立片段 `qwen<版本>-max`，允许供应商/路径前缀与日期后缀，排除 qwen-plus/notqwen4-max/qwen4-maxi/非日期后缀），`server/models.ts` 复用 `compareDeepSeekModelNames` 解析实时目录最新千问 max；不写死日期型号。④ 升级任务返工与切源钉定同一千问型号、仅在同型号供应商间切换；旧的无 escalation 标记 qwen/glm 任务仍迁移 DeepSeek；钉定千问下架明确失败。升级任务全部供应商耗尽交回主会话（同机跨主机规则按规则转 Gemini Neon），不能再升级第三个 DSH 模型。⑤ `dsh_pool_status` / `recentJobs` 暴露升级来源、脱敏限长原因、结局状态/返工轮数与逐轮记录；工具说明、系统提示、设置页说明同步，共用分级文字及固定 SHA-256 不变。先红后绿证据与报告见 `artifacts/self-check-133/fix-166/`、`fix-151/report-166.md`（均不入 Git）。
- `2026-12-23`（派单 154-A 门禁失败续修，基线 dev `d645612` / v0.9.10，先推 dev 再重新走正式发版）：① `tests/server-entry.test.ts:766` 旧标题断言同步为主控批准的本机作用域完整标题，同时断言「仅适用于本机」与「调度模型固定为 DeepSeek」；复核 `git grep -- tests`：无其他旧正向标题或旧常量引用，旧「省略时默认 high」仅为各测试的负向禁止断言。② prune 超时根因实验（证据 `fix-154/evidence-a/rootcause-*.log|json`）：（a）未复现/不成立——给真实入口的 StateStore 加载注入 500ms 延迟，`getSnapshot` 等 `readyPromise`，prune-temp-write 在 read-resolved 后 6–10ms 才开始，stale 正常移除；（b）证实且影响产品——同一 `StateStore.saveBreakerMutation` 真实默认写盘与每 10ms `readFile(state.json)` 轮询并发，100 次写盘 8 次 `EPERM rename` 耗尽有界重试（失败耗时约 353–397ms，无轮询纯写 5 次仅 6–23ms 且全成功）；真实入口注入一次瞬态 EPERM（初始+3 重试共 4 次写尝试）时旧代码 warnings=[]、内存与磁盘 stale 均保留、未降级，恢复写盘后第二次目录刷新自动重试成功；（c）纯负载无轮询/无注入时全部成功，隔离原用例绿，负载可放大延迟/碰撞概率但不是被吞掉的根因。③ 产品修复 `index.server.ts`：新增 `pruneStaleBreakersBestEffort` 统一四处 best-effort prune（catalog onCatalogRefreshed、启动就绪后、供应商变更同步、懒加载刷新），`pruneLogThrottle = createFailureThrottle()`，首条+每第 10 条 `console.warn`（含 xN、`sanitizeLogText(redactHomePath(message))`、≤320），成功 `reset()`，disposed/`write aborted` 忽略；不改 `StateStore` 与 `server/models.ts`。修复后同一注入实验首轮输出 `Stale breaker prune persist failed (x1): EPERM: injected transient write lock`，次轮落盘成功且不重复告警。④ 测试：既有 legacy prune 用例显式注入 StateStore 并在 `getSnapshot` 后 `await stateStore.flush()` 等写队列明确完成信号，删除每 10ms 轮询与自设 2s 截止，活跃保留/stale 移除断言不变；新增延迟加载门控不变量（旧代码即绿）与注入瞬态写盘失败回归（旧代码红：首失败日志 actual=0 expected=1；修复后绿，同时验状态不丢、次轮重试成功、成功重置 x1）。定向 140/140 绿（含完整 `server-entry` 28/28、`state-store`、`model-catalog-callback`、`log-sanitize`、`log-home-redaction-m1`、`deepseek-only`、`errors-and-models`、`dynamic-model-lock`、`audit-143a`、`usage-source`、`prompt-boundary`），typecheck exit0；4 个同步哈希 CPU 子进程 + 2 个 64KiB fsync/rename/读回 I/O 子进程负载下完整 `tests/server-entry.test.ts` 串行重复 10 次全部 28/28 pass、0 次 prune 失败告警，单次墙钟 4.1–9.7s，负载子进程全部自行终止。
- `2026-12-23`（派单 154-A 发版前提·依赖对齐单独提交）：本机开发/发版宿主已是 Paseo `0.22.3`，`check-host-compile` 要求插件依赖与宿主一致，原精确钉 `0.22.2` 过不了 `release.mjs`。`package.json` 已有的 `@getpaseo/plugin`（dev）与 `@getpaseo/client`（runtime）精确升到 `0.22.3`，`npm install --no-audit --no-fund`（changed 4 packages）更新 `package-lock.json`：仅 `@getpaseo/{client,protocol,relay,plugin}` 四个包的版本/解析地址/完整性变化。两版接口逐字节相同；`paseo-plugin.json.requirements.paseo` 保持 `>=0.22.2`；不改 `scripts/` 母版、不改版本号、不在此提交发版。同步 `OVERVIEW.md` 当前 SDK 版本说明与本档案现时态记录；历史记录及实测证据中的 `0.22.2` 保留。
- `2026-12-23`（派单 154-A / F-154A-01+F-154A-02，基线 dev `4c9b0a0` / v0.9.10，仅推 dev 不发版）：① F-154A-01——`shared/settings.ts` 把原 `SCHEDULING_THINKING_POLICY` 拆为唯一共用分级文字 `SCHEDULING_THINKING_TIERS`（固定 SHA-256 `ee9d89c6…34c88d8e`）与派发入口专属 `SCHEDULING_DISPATCH_DEFAULT_SEMANTICS`（「通过 dsh_dispatch 派发时省略则默认 high。」）。已核实 `resolveSchedulingThinkingOption` 对已声明档位取最近、等距取更高，明确不支持推理返回 null，共用分级文字按代码实际行为表述。`server/prompt.ts` 的 `buildSchedulingGuidance` 增加仅派发入口使用的 `dispatchEntry` 标记：`dsh_dispatch` 工具描述与系统提示第 7 条携带派发默认；`dsh_followup` 描述只拼 `SCHEDULING_THINKING_TIERS` 并保留「省略则沿用原任务等级」，不再出现旧「省略时默认 high」。`index.server.ts` 的 `dsh_dispatch` 入参 describe 改用两个实际常量。② F-154A-02——系统提示第 6、7 条与 `dsh_dispatch` 描述把本机约束（禁用本机手动 `create_agent`、耗尽交回主会话等）限定为经 `dsh_dispatch` 派发的本机任务（含返工），并写明同机带跨主机主控规则时 `create_agent` 跨主机派单及其推理等级、全部耗尽后的降级按跨主机主控规则执行；作用域文案不写死 `dsh_followup`，保留禁用该工具时提示词不点名它的既有契约。③ 防漂移测试：`deepseek-only`/`errors-and-models`/`dynamic-model-lock`/`server-entry` 改为读取实际导出常量并从实际渲染/工具描述断言；新增固定哈希、派发/返工分流、CHO 渲染无旧措辞与跨主机作用域回归。先红：旧实现上三个单测文件 50 项 6 红、`server-entry` 目标用例 1 红；修复后定向 67/67 与 `server-entry` 目标用例绿。④ 仅改提示词、常量、注释、REQUIREMENTS/OVERVIEW 与测试，未改运行时行为；证据 `artifacts/self-check-133/fix-154/evidence-a/`（不入 Git）。
- `2026-12-23`（派单 143-A，audit-142-z1 §3.3 DSH02/03/06/07/08，基线 dev `bdba71d` / v0.9.10，仅推 dev 不发版）：① DSH02 必修——`#resolveSchedulingTarget` 改为显式 `pinModel`：既有 DeepSeek 任务在返工与切源都钉定 `job.targetModel`，目录出现更新版本不换型号；原型号下架时返工返回新状态 `pinned_model_unavailable`、切源终态 `failed` 并说明，绝不静默换到其他 DeepSeek 或 qwen/glm；旧 qwen/glm/空/其他厂商目标的迁移规则与新任务取最新规则不变。新 `tests/audit-143a.test.ts` 先红后绿：旧代码 4 红（返工漂移到 1214、下架返工仍 dispatched、下架切源把 targetModel 改写为 1214、非推理返回 high），2 条保留旧语义用例绿；修复后 6/6 绿。② DSH03——`SupplierStore.resolveSchedulingModelName()` 复用唯一 `resolveSchedulingModel`+schedulingModel 偏好（与引擎同源），`index.server.ts` 用量源 `readPool` 改用它，不再复用旧手动默认 `resolveEffectiveDefaultModelName()`；无可用 DeepSeek 时有启用供应商显示“无可用 DeepSeek 调度模型”。先红：旧接线实际返回 `qwen4-max（可用 1/1 供应商）`、旧文案“无启用供应商”；修复后 server-entry 真实注册路径与 usage-source 纯函数 2/2 绿，手动默认仍为 qwen4-max。③ DSH06——`RawProviderModel/DshModelCandidate` 新增显式 `thinkingSupported`（真实 `SupplierStore.buildRawProviderModels()` 对 `reasoningEfforts:false` 标 false，外部未知目录不带声明保持旧语义）；`resolveSchedulingThinkingOption` 对明确不支持返回 null；DispatchResult/FollowupResult 增 `thinkingEnabled` 且 thinkingOptionId 可 null；运行时不写 thinkingOptionId 只写 `thinkingEnabled:false`，`requestedThinkingOptionId` 清除名义 high，StateStore 落盘/重载保留；子代理 config 省略 thinkingOptionId，`switchAgentModelInPlace` 对 null 仅切模型不走 `setAgentThinkingOption`/不携带档位；Snapshot schema `effectiveThinkingOptionId` 可空并增 `thinkingEnabled`。真实 SupplierStore→engine→FakePaseo 回归先红（旧返回 high）后绿 2/2，dsh-030 真实 store→provider 非推理不转发保持。④ DSH07——`tests/path-redaction-vectors.test.ts` helper 显式透传 cap，500 字用例真实调用 `sanitizeLogText(redactHomePath(long), cap)` 并断言长度 cap+1/省略号/幂等/无残片/完整文案 mustContain；旧实现本身正确该组 60/60 绿，属于修复名不副实的覆盖（中途测试填充曾因连续 32+ 字符被凭据规则归并而断言失败，已改用短词填充后复跑绿）。⑤ DSH08——REQ-01 active 验收底线同步 `>=0.22.2`（与 `paseo-plugin.json`、共享母版一致），历史沿革不改写。
- `2026-12-22`（派单 140-A 补充，139 横扫出口并入 + 统一验收样例，基线 dev `42588d2`，仅推 dev 不发版）：双层路径脱敏（日志级主目录整段归一 ~/显示级全路径遮罩）+ 20 条合成样例仓内夹具逐条验收（mustNotContain/mustContain/幂等/跨 200/500 截断边界）；discoveryError、state-store 展示摘要、settings-gate、failRequest/failPrompt、engine 通知正文并入显示级；launcher 内嵌同构升级；非主目录绝对路径界面零残留、日志保留排障、功能数据（backupDir/URL/MIME 等）显式保留。先红后绿：样例旧实现 38/60 红落盘 `artifacts/self-check-133/fix-140a/red-vectors-dsh.log`；实现后样例 60/60 绿 + 全套门禁绿（server-entry legacy prune 2s 预算全套并行首败、隔离复跑绿，负载抖动如实记录）。REQ-11 增补验收场景 7 与 3 条样例绑定；DSH-02-U1/U4、M1-W1 旧契约按整段遮罩更强契约升级。
- `2026-12-22`（派单 141 / R51，基线 `origin/dev` `42588d2` / v0.9.10，仅本地分支 `feat/dsh-deepseek-only` 提交，不推送不合并不发版）：新增 REQ-13“调度固定 DeepSeek，只按任务选择推理等级”。① `shared/settings.ts` 新增 `SCHEDULING_MODEL_FAMILY=deepseek`、`DEFAULT_THINKING_OPTION=high`、`LEGACY_MANUAL_DEFAULT_MODEL=qwen4-max`、`DEFAULT_MANUAL_THINKING_OPTION=auto` 与两仓共用的 `SCHEDULING_THINKING_POLICY` 口径文本；`DEFAULT_TARGET_MODEL` 保留导出名但语义收敛为 DeepSeek 族标识，未写死任何带日期模型名。② `server/models.ts` 新增唯一 `resolveSchedulingModel`（实时目录只取 DeepSeek 族；设置指定可用 DeepSeek 优先，否则按自然版本比较取最新，与目录顺序无关）与调度专用 `resolveSchedulingThinkingOption`（省略/auto→high，不支持取最近已声明档、等距取更高档）；旧 `resolveThinkingOptionForCandidate` 与新增 `resolveManualDefaultModel` 仅供手动会话，手动“auto=最高档”及旧 qwen4-max 默认顺序未变。③ `server/engine.ts` 派发、返工、重启恢复后的返工/切源全部经 `#resolveSchedulingTarget`：旧 `model` 入参忽略且不报错，成功返回体新增 `model/modelName/targetModel` 实际 DeepSeek 模型名并保留 `modelId`；旧 qwen/glm 任务记录下次返工复用原会话原地切换并写回新目标，健康运行中的旧回合不打断；切源固定同一 DeepSeek 模型仅在供应商间切换，旧任务失败切源迁移 DeepSeek；无 DeepSeek→`no_models`、全耗尽→`all_exhausted`，绝不回落其他模型；托管子代理档位用新映射，手动新建分支逻辑与默认不变。④ `server/prompt.ts` / `index.server.ts` 去掉 `dsh_dispatch`/`dsh_followup` 的 `model` 入参，提示词、工具描述、状态工具说明只保留固定 DeepSeek 与推理等级口径，删除旧静态日期模型、其他模型擅长项与“改选/更擅长”话术；动态上下文仅展示解析到的 DeepSeek 及声明档位。⑤ `shared/suppliers.ts` / `server/supplier-store.ts` / `shared/contracts.ts` / `client/supplier-manager.tsx`：旧 `routingRoles.defaultModel/fastModel/complexModel` 原样保留并继续服务手动默认/导出，新增专用 `routingRoles.schedulingModel`（空=自动，只接受 DeepSeek）；更新 RPC 入参字段可选，旧客户端三字段更新与旧导出包 merge 导入不覆盖新选择；设置页三角色合并为单一“调度模型（DeepSeek）”（自动+已启用 DeepSeek，无 DeepSeek 清楚提示且仅自动项）。⑥ 先红后绿：旧代码上新增 `tests/deepseek-only.test.ts` 11/11 行为红（派发落 qwen、旧任务不迁移、默认 max、提示缺新口径、新设置字段丢失），实现后 11/11 绿；`tests/dynamic-model-lock.test.ts` 按新契约重写并保留手动保护，`errors-and-models/server-entry/prompt-boundary/rpc-boundary-leak-140a/settings-screen/settings-helpers/supplier-header-redaction/dsh-patch/ui-structure` 旧断言同步；真实浏览器 `verify:ui` 18/18（新增桌面/390 无 DeepSeek 提示、桌面选择保存重开、390 选择保存重开与几何/零溢出断言）。红绿与门禁日志见 `artifacts/r51-dsh-deepseek/`（不入 Git），报告 `report-141.md`。
- `2026-12-22`（派单 137-A 验收返工，基线 dev `87677ab` / v0.9.10，仅推 dev 不发版，ASC/ag 冻结零触碰）：M1 顺序缺陷根治——137-A 新增的 16 处 `redactHomePath(sanitizeLogText(...))` 为先截断后脱敏，自定义/长主目录路径跨 200 字截断边界时 home 前缀被截断致匹配失败、漏出用户名残片（如 `D:\MyU…`）并浪费诊断预算；统一翻转为 `sanitizeLogText(redactHomePath(...))`（对照 dsh-launcher.ts:1121/1217/1237 既有正确顺序），7 文件 16 处逐文件 grep 零倒序残留。先红后绿：87677ab 上 M1-U10 跨边界回归红（机制实证残片 `D:\MyU…` 可见 + 16 处倒序）落盘 `artifacts/self-check-133/fix-137a/red-baseline-dsh-order.log`（不入 Git），翻转后 M1 13/13 绿 + 全套门禁绿。REQ-11 场景 5 增补顺序契约与 M1-U10 绑定。
- `2026-12-22`（派单 140-A，R46 终审 audit-138-z1 立项 DSH-F1 必修/DSH-F2/DSH-F3，基线 dev `4391701` / v0.9.10，仅推 dev 不发版）：① DSH-F1 RPC/工具边界统一脱敏收口——新增 `server/rpc-boundary.ts`（wrapPluginHandler/sanitizeRpcError/sanitizeDisplayText/RPC_BOUNDARY_MARKER），`index.server.ts` 全部 15 RPC + statusUpdates 订阅注册经统一包装（取消类错误原样透传、name/code/固定文案保留、store 内部原始错误不改写），成功返回展示文本（testSupplierConnection.error/upsertSupplier.warning/breaker.lastError/job.lastError/settings read_error/工具 gate 提示）构造点先脱敏后截断；契约测试逐 RPC 注入私有路径标记（fs 故障双替身/方法级抛错/上游 500 响应体/熔断 lastError 种子）+ 结构性标记断言（新增未包装自动红）。② DSH-F2 managed-provider `redactSessionErrorText` 统一漏斗补主目录脱敏，覆盖 shortFailureReason 日志/lastError/设置页 hint 与 failRequest/failPrompt/failManagedOpen 宿主 session 错误文本；engine errorMessage 仅主目录脱敏保持分类输入稳定。③ DSH-F3 OVERVIEW/REQUIREMENTS 两处 `teardown.mjs` 笔误改 `teardown.ts`，两份文档 43 处仓库文件引用程序化核对全部存在（2 处命中为运行期路径模板与工作区级跨仓引用，非笔误）。④ verify:ui 桥接 reset/clear 改经真实 createServerContribution 注册边界 handler，新增 fs 故障注入真实浏览器点击流用例（失败 toast 零主目录/用户名且错误码可读 + 故障清除后重建恢复闭环）；测试夹具默认临时 store 隔离（修复过程中发现并纠正未注入夹具误写真实 ~/.paseo state.json 的隔离缺陷，5 个测试残留 job 已精确清除、40 个合法历史 job 与 providers.json 零改动）。先红后绿：契约层旧代码 18/19 红（全部真泄漏，1 条固定文案保护绿）落盘 `artifacts/self-check-133/fix-140a/red-baseline-dsh.log`；UI 层旧桥 13 绿 + 新用例红（toast 逐字渲染 `C:\Users\Administrator\…`）落盘 `red-ui-dsh.log`；修复后契约 23/23 绿 + verify:ui 15/15 绿 + 全套门禁绿。REQ-11 增补验收场景 6 与 15 条绑定。

- `2026-12-22`（派单 137-A，R46 集中根治，audit-136-z1 立项，基线 dev `a843ac95` / v0.9.10，仅推 dev 不发版）：① M1 必修根治——主目录路径脱敏全仓横扫（134-C 点名外的同类漏网一次统一修复）：ephemeral-cleanup/dsh-patch/state-store/dsh-sync/engine/managed-provider/models/index.server 共 8 文件路径诊断出口逐点包 `redactHomePath`，锁死 `#loadBlockedError`/`#runtimeWriteDegradedError` → `persistenceError` → 设置屏 hint 与 `discoveryError` → 设置屏 hint 两条 UI 展示链零 OS 用户名/主目录泄漏；维持不并入全局漏斗边界（Windows tmpdir⊂homedir）。② S1 verify:ui 移植 session-workbench SW-01 有界收尾（5s 超时帽 + SIGKILL 兜底 + closeAllConnections + 故障隔离 + setup 失败同样清理），新增 `tests/ui-e2e/teardown.ts` 助手与 `tests/teardown-bounded.test.ts` 回归。③ O8 verify:ui 增补 390×844 供应商编辑器展开态真实点击与无裁切/零横向溢出几何断言；过程中发现 DOM 替身 VIEW_BASE 缺真实宿主 react-native-web `view$raw` 的 minWidth:0/minHeight:0（0.22.2 web bundle 只读实证）导致窄屏假溢出，修正替身保真度（生产 UI 无需改动）。④ C1 `requirements.paseo` `>=0.22.0` → `>=0.22.2`（母版 137-M REQUIRED_PASEO 对齐，sync-gates --apply 同步门禁/连接模块），OVERVIEW 现时态底线叙述同步。先红后绿：旧代码 12 红（M1 行为 11 + wiring 1）+ S1 import 红 + 覆盖探针红 + 无界收尾 watchdog 挂起实证，落盘 `artifacts/self-check-133/fix-137a/red-baseline-dsh.log`（不入 Git）；修复后全门禁绿 + verify:ui 14/14。REQ-11 增补验收场景 5 与 13 条绑定、REQ-04 增补验收场景 4 与 6 条绑定。
- `2026-12-22`（派单 134-C，DSH-01/02/03 + OVERVIEW 修正，audit-133-g1 立项，基线 dev `9cd48654` / v0.9.10，仅推 dev 不发版）：① DSH-01：维持「零空闲子进程」deferred connect 架构（不加后台预热），本档案「非目标与显式取舍」补充显式取舍说明（首开 ~25s 中 base connect 占 78%/19.65s、热开 ~5s）。② DSH-02：`server/log-sanitize.ts` 新增 `redactHomePath`（home 前缀→~ 归一 + 其他用户 home 段脱敏，绝不并入全局脱敏漏斗），`managed-provider.ts` 两条 baseCmd 诊断与 `dsh-launcher.ts` 内嵌同构函数的 spawn/transcript/projcache 路径诊断整段脱敏；REQ-11 增补验收场景 4 与 5 条绑定。③ DSH-03：`index.server.ts` 直调 `server.registerProvider(...)`、`userNotifications: server.notifications`、`server.registerUsageSource(...)`，移除过时旧宿主降级注释；横扫补齐 `view-model-contracts.test.ts` 替身的 registerUsageSource/notifications；REQ-01 增补验收场景 4 与 3 条绑定。④ OVERVIEW.md 修正陈旧「cage runs 0.22.1」事实描述为四机均 0.22.2（`requirements.paseo` 暂维持 `>=0.22.0` 与当前 sync-gates 一致，由后续 134-D 统一抬升）。先红后绿：旧代码 8 红（DSH-02 五条 + DSH-03 三条）落盘 `artifacts/self-check-133/fix-134c-ag-dsh-sw/red-baseline.log`（不入 Git）；修复后全门禁绿 + verify:ui 复跑稳定。

- `2026-12-21`（派单 131-C / R44，基线 dev `2682aa5` / v0.9.9，仅推 dev 不发版）：① `shared/suppliers.ts`：`inferOfficialThinkingProfile("qwen4-max")` 的 `supportedLevels` 移除供应商不支持的 `minimal`（实测 HTTP 400：level "minimal" not supported, valid levels: low, medium, high），收敛为 `["off", "low", "medium", "high", "xhigh", "max"]`，`defaultSelectedLevels` 不变，新增 `note`「支持 off / low / medium / high / xhigh / max（不支持 minimal）」；全局 `ALL_THINKING_LEVELS`、`MODEL_THINKING_ORDER`、`THINKING_LEVELS`、`o*` / `gpt-*` 与通用 `^qwen` 的 `minimal` 全部保留。② 显式 `"minimal"` 经 `SupplierStore.resolveThinkingOptionFor` 与 `session.open` / `configure` 安全映射为最高已声明档 `"max"`（复用 R41 未声明档位映射，零新增生产逻辑）。③ `tests/supplier-store.test.ts`、`tests/dynamic-model-lock.test.ts` 断言/夹具同步，`tests/dsh-030-contract.test.ts` 新增 R44 回归，`tests/ui-e2e/verify-ui.mjs` 新增未展开零 minimal 芯片与「显示全部 7 档」开关显式断言（先红后绿日志 `artifacts/self-check-0222/fix-131c-qwen-minimal/red-baseline.log`，不入 Git），`REQ-07` 补验收场景与绑定。
- `2026-12-21`（派单 122 / R41，基线 dev `c4170b3` / v0.9.8，仅推 dev 不发版）：① `shared/suppliers.ts`：`inferOfficialThinkingProfile("glm-5.4")` 收敛为 `supportedLevels` / `defaultSelectedLevels` 仅 `["low", "high", "max"]` 并更新 `note`。② `server/supplier-store.ts` & `server/managed-provider.ts`：新增 `SupplierStore.resolveThinkingOptionFor`，托管思考模型未声明 `"off"` 时在 `session.open` 与 `configure`（`target === "thinking"`）将 `"off"` 映射为最低已声明开启档（如 `"low"`），其余未声明档位（如 `"medium"`）映射为最高已声明档；`buildManagedProvidersPatchObject` 新增最小安全 provider 级 `reasoning` 写入策略（仅当全部模型均为思考模型、存在未声明 `"off"` 模型且存在公共非 `"off"` 档位交集时按 `high`/`low`/… 优先级写入）。③ `tests/supplier-store.test.ts`、`tests/dsh-030-contract.test.ts`、`tests/dynamic-model-lock.test.ts` 同步并新增对抗回归（先红后绿日志 `artifacts/dsh-provider-cleanup/red-baseline-dsh-r41.log`，不入 Git），`REQ-07` 补绑新测试。
- `2026-12-21`（派单 120-C，基线 dev `efc570af` / v0.9.8，仅推 dev 不发版）：① DSH-01 根治上游代理 502/传输错误 `[HTTP 0]` 不熔断缺陷——`failProxyRequest` 记录 `httpStatus: 502`、`rawCode: "upstream_proxy_error"`、`failureKind: "supplier_unavailable"`；`errors.ts` 分离任务级故障与供应商网络/网关故障，保留 5xx 含糊 quota 防误锁与 `isUncertainTransportError` 语义，`formatHttpFailureTag` 兜底杜绝非法 `[HTTP 0]`；`engine.ts`、`settings-helpers.ts`、`settings-screen.tsx` 区分不可达短冷却与非额度任务错误并展示倒计时与 `lastError`。② DSH-02 SDK `@getpaseo/plugin`、`@getpaseo/client` 升至 `0.22.2` 并同步 lockfile（`requirements.paseo` 保持 `>=0.22.0`）。③ DSH-03 `openProxiedHttpRequest` 实现两阶段超时（建连/CONNECT/TLS 默认 15s，`connect`/`secureConnect` 后切 `requestTimeoutMs` 护航长思考首字节）。④ DSH-04 `redactSecretFromError` 补齐 URL userinfo、敏感 query 参数值与通用密钥前缀脱敏。⑤ DSH-05 清理 `OVERVIEW.md` 矛盾的 `>=0.21.5`/`0.22.1` 现时态段落。⑥ DSH-06 `verify-ui.mjs` 接入真实 `StateStore`（覆盖 `supplier_unavailable`/`quota`/`half-open` 与真实点击清除）并补齐 `390×844` 窄屏无水平溢出断言。⑦ G1-MASTER-04 同步母版清理 `server/local-daemon.ts` 及测试中的旧凭据/sockPath 引用。先红后绿证据见 `artifacts/self-check-0222/fix-120-c/`（不入 Git）。
- `2026-12-20`（派单 100-C，R31，基线 dev `fe1b0f6` / v0.9.7，仅推 dev 不发版，严禁触碰运行中 DSH 进程）：① DSH-1 畸形模型元组确定性快速失败——checkManagedModelSelection 新增 malformed 判定（先于托管命中与普通 ID 放行分支），openSetup 早于 ensureInner 零进程开销拒绝 + session.configure 统一拦截，可行动中文报错列出收到串与格式指引；普通模型 ID 与合法元组行为 100% 不变。先红后绿：旧代码单元用例红（畸形串返回 ok）、集成用例红（畸形串启动内层连接、supplier=default 误标签重现）→ 修复后 0 次内层连接快速失败绿。② DSH-2 生成启动器 6 处错误回调 process.stderr.write 整段接入自包含 sanitizeLogText（邮箱/Bearer/URL 凭据/密钥键值/长秘密串先脱敏再限长 200），全文件横扫无遗漏；函数级/结构横扫/真实进程级三条回归先红后绿（修复前真实 stderr 明文泄漏邮箱/Bearer/密钥红 → 修复后全脱敏绿）；check-log-sanitize 新门禁 0 违例。③ L-5 manifest 底线 >=0.21.5 → >=0.22.0（四机统一 0.22.1；本仓生产代码无 <0.22.0 降级分支，横扫确认），OVERVIEW 现时态契约叙述同步；G1-14 共享 local-daemon-connection.ts redactAndCapLog 严格限长经 sync-gates 母版同步。REQ-01/REQ-11 增补验收场景并绑定新测试。
- `2026-12-20`：派单 82-C 收口（主控裁定）：主控肯定 REQ-06 不伪造绑定/不弱化规则的停手汇报，并在 requirements-spec.md §三.7 确立根因层规则——UI_REQ_RE 一字不删，引入带机械防滥用护栏的 `- 渲染面：`host-native`` 显式声明（仅适用纯服务端协议、插件客户端零自绘 UI、由 Paseo 宿主原生界面负责显示的条目）。据此为 REQ-06 添加 `- 渲染面：`host-native`（理由：插件仅提供服务端 installation.inspect 与 checkForUpdates 契约，client/ 零安装状态渲染，显示面由 Paseo 宿主原生供应商面板负责）`；门禁强制三条防滥用约束（① 非空理由、② 禁任何 STATIC 绑定、③ 醒目 REMINDER），校验通过后跳过该条目 U1。母版自测先红后绿（red-baseline-host-native.txt 5 红 → selftest-green.txt 59/59 全绿）。未改生产代码、未新增测试、未弱化 U1 词表。
- `2026-12-20`：派单 82-C（R26 共享门禁 U0–U5 升级）：REQ-08（标题/原始需求含「用量面板」，插件设置屏含 usagePanelEnabled 开关 client/settings-screen.tsx:459）按 U1 如实补绑既有真实浏览器 E2E `tests/ui-e2e/verify-ui.mjs` 设置屏 PageLayout 真实渲染用例（真实渲染含用量面板开关节的设置屏并断言像素高度>0）；discover/开关动态生效逻辑仍由 usage-source 绑定覆盖。另：REQ-06（installation 探测与更新检查）经实跑核查为纯服务端协议 REQ——验收场景 100% 服务端契约（inspect/checkForUpdates），插件客户端不渲染任何安装/版本信息（显示面为宿主原生供应商面板），仓内无真实用例覆盖安装显示；按红线不伪造绑定、不弱化 U1，已单独标记停手汇报待主控校准裁定（详见 artifacts/goal-zero/r26-fix-82C/report.md）。仅补绑既有真实用例，未改生产代码、未新增测试。
- `2026-12-20`：派单 82-B2（R26 G6）：新增真实浏览器 UI E2E 门禁 `verify:ui`（`tests/ui-e2e/`，playwright-core + react-dom 仅 devDependencies，PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1，回退系统 Edge 无头）并串入 `npm test`。真实 react + react-dom 在忠实 0.22.1 PageLayout 滚动壳体中渲染生产设置屏与 SupplierManagerSection；供应商 CRUD RPC 经 HTTP 桥接真实服务端 SupplierStore（临时目录，绝不触碰 ~/.dsh），脱敏/跨 origin 拒绝/回填/排序均为生产服务端代码。10 项真实点击与像素断言检查连跑 5 次 0 失败。REQ-04 补齐真实浏览器绑定。fetch/test 的上游网络栈为文档化最小替身（其真实网络行为由 tests/model-fetcher.test.ts 与 tests/errors-and-models.test.ts 覆盖）。
- `2026-12-20`：派单 65-B（R2-G2 统一根治）：REQ-10 补 stderr maxBuffer 验收与绑定（R2-G2-05）；REQ-11 补全出口收敛验收与静态扫描绑定（R2-G2-02）；REQ-12 补重试路径贯通验收与绑定（R2-G2-01）。R2-G2-06 经宿主源码复核（plugin-process.js invoke 仅传 {paseo}，SDK PluginHandlerContext 无 signal）重新归类为上游 SDK 能力边界，已回退错误接线，不影响 REQ-12 的 fetchUpstreamModels 层取消承诺。OVERVIEW.md 版本说明新增 Unreleased 与 v0.9.5 条目。
- `2026-12-20`：依 R20/派单 51-B 首次建立本档案；REQ-01…09 为历史需求忠实还原（待用户核对），REQ-10…12 绑定 51-B 修复（commit 5e6e02f，dev）。
