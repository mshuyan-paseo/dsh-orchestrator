# Changelog

## Unreleased

### R200 阶段 1 · 数据面供应商故障事实与单飞同构健康探针

- 新增 `dsh-orchestrator.get-supplier-failure-facts`：纯只读、零副作用；按 `supplierId.trim().toLowerCase()` 统一主键返回每供应商 `lastSuccessAt` 与至多一条最新脱敏故障事实（`quota_exhausted` / `supplier_unavailable` / `rate_limit_burst`；`httpStatus`/`code` 可空，错误文本先脱敏且 ≤300）。代理层同时记录最近成功与最新故障，`activeFailure` 仅在故障严格晚于最近成功时非空，真实 2xx 成功可清除先前的 429/503 冷却，200 伪装错误包络与 SSE 错误帧不计成功；无 HTTP 响应的拒绝连接、DNS、TLS/隧道复位与超时只归 `supplier_unavailable`。
- 新增 `dsh-orchestrator.probe-supplier-health`：严格入参校验，复用 `openProxiedHttpRequest` 与 `classifyStructuredUpstreamFailure`，经规范化 `${baseURL}/chat/completions` 发送最小真实推理（`Reply OK`，`max_tokens:16`）。受管供应商优先使用存储密钥/自定义头/`apiKeyEnv`，无受管命中时只读回退本地 `~/.dsh` 的 acp+home 有效路由（不写盘）；模型按调度模型归属优先、最新 DeepSeek 回退、首个启用模型回退，显式 `modelName` 优先。分类覆盖 `available`、`quota_exhausted`、`non_quota`、`probe_protocol_error`、`config_error`；返回原因与 code 仅含脱敏限长文本，绝不泄露 API Key、Authorization、私有路径或上游原始正文。
- 探针严格按 canonical id 单飞：并发调用复用同一个在途 Promise 且只发一次上游 HTTP；最近结果在 10 秒冷却窗内遇 `force:true` 返回缓存并标记 `throttled:true`，自动探测不节流；dispose/取消立即终止在途请求且不写入缓存或故障事实。
- 两个新 RPC 的输入/输出均为严格 Zod Schema，并在 `index.server.ts` 统一经 `handleSanitized`/`wrapPluginHandler` 注册。新增 `tests/r200-supplier-failure-facts.test.ts`、`tests/r200-supplier-health-probe.test.ts`、`tests/r200-rpc-contract.test.ts` 共 20 例（未改生产代码前先红：16 tests / 0 pass / 16 fail）。

## v0.9.17（2026-12-27）

- 基线已发布版本；历史版本说明见 `OVERVIEW.md` 的「Version notes」。
