# XingChi Session Keeper（magpie 网关中间件）

把 magpie 已在用的供应商（如 XingChi 中转站）从「每会话上限」里解放出来。上游现在按**会话内的模型回复轮数**计上限（如每会话 100 轮，超限返回「已回复 N 轮，请 /compact 或 /new」），**光换会话 id 已经不够**——Codex 每轮都带完整历史，换 id 后上游依然按对话内容数轮次。

本中间件在请求发往供应商之前，**把较早的历史归档**——旧轮次压进一条带标记的 JSON 记录消息，原生只留最近若干条，并同时换新会话标识。旧内容仍在上下文里（不是删掉），但原生模型输出项数远低于上限，正常请求和 magpie 的 remote compact 请求都不会再撞墙。

纯网关中间件——挂在你**已有的**供应商和登录上（内置订阅、API key、别的插件提供的供应商都行），自己不做任何登录。

## 核心机制：历史归档

上游按「会话内模型已回复多少轮」计数（应答里常见「当前会话模型已回复 105 轮，达到上限」）。compact 请求同样带全量历史，所以 magpie 的 remote compact 也会失败。

中间件挂两个钩子：`onProvider`（一切发往供应商的请求）与 `onRequest`（路由阶段，专补 remote compact——`onProvider` 收不到它）。两次都过时按请求体去重，只处理一次。每次处理都：

1. **归档旧历史**（`maxTurns` 默认 65，`keepRecent` 默认 24）：原生模型输出项达到阈值即把较早的记录压进一条 `user` 消息，内容为 JSON，带标记 `[Archived conversation records: ...]`。文字照旧留在上下文里，只是不再是原生角色/布局。原生只留最近 `keepRecent` 条。
2. **保配对**：按 `call_id` 把工具调用与结果绑成组，切点不穿过未完成或跨界的配对。未完成调用留在原生历史。
3. **保不动的内容**：`system`/`developer` 指令、图片/文件等非文字块、原生 `compaction` 数据一律保留原生，不归档。
4. **换新会话标识**：一旦归档，立即分配新会话 id，同步到会话标记与字段改写。
5. **清理会话引用**：删除 `previous_response_id` / `conversation` / `conversation_id`（只在有内联历史时删）、旧 `prompt_cache_key`、`reasoning.encrypted_content` 与可移植消息 `id`；设 `store:false`。

归档目标不是固定值，始终留在上游 100 轮硬上限之下：

| 情形 | 目标 |
| --- | --- |
| 常规 | `maxTurns`（默认 65） |
| 请求体已达 100 轮（如上游报的 105 轮） | 强制深压到 60 |
| remote compact 请求（指令里含 summarize/摘要/compact） | ≤ 50 |
| 该对话曾撞过墙 | 目标减半（下限 8），并一直保持收紧 |

计数按「用户轮起点」再叠加工具项，只会高估不会低估，因此处理后必然低于上游计数。

代价：归档改变旧消息的原生角色与布局，不保证模型行为完全等价；原始推理状态不完整保留。旧文字仍占 token，归档不明显省 token。

## 会话标识字段改写（Codex / Responses 及兼容客户端）

对发往启用供应商的请求体里的 `prompt_cache_key` / `session_id` 字段，提供三种模式（选项 `sessionFields`，默认 `replace`）：

- **`replace`（默认）**：把轮换的会话 id **写入**这两个字段（原字段存在才写）；
- **`strip`**：删除这两个字段；
- **`off`**：不动。

不依赖协议判断（只认字段存在），模型、`tools`、`instructions`、`store`、认证信息等一概不动；未启用的供应商请求原样放行。

## 版本变更

**0.7.0**：修两个致命 bug——(1) 之前只有 `onProvider`，而 magpie 的 **remote compact 走 `onRequest`**，到不了 `onProvider`，所以普通请求压了几万次、compact 却从未被压、永远带全量历史打上游并 3 连败进冷却；现补 `onRequest` 专处理 compact（路径 `/compact` 或摘要指令命中），`kind` 也改为按请求体形状推断（compact 常无 `ctx.protocol`，原来会退化成 `chat` 去读不存在的 `body.messages` 而不压）。同一 body 被两个钩子都过时用 WeakSet 去重，不会压两遍。

**0.6.0**：核心从「窗口截断（旧轮次直接丢）」改为「归档（旧轮次压成 JSON 记录留在上下文里）」，并整合 `magpie-xingchi-session-reset` 的做法：按 `call_id` 保配对、保留指令/媒体/原生 compaction、清理服务端会话引用、`store:false`、只有服务端引用且无内联历史时不删引用字段。新增 `keepRecent`（默认 24）与 `dropReasoning`。

**0.5.0**：修复 0.4.0 仍会撞墙的三个缺陷——(1) 计数只数 `assistant`，漏掉 reasoning / `function_call`，上游 105 轮时我们只数出 ~85 轮而不压缩；现按用户轮计数（高估不低估）。(2) 目标写死 80，与上游 100 只差 20 轮余量，抖动一次就超；现改为动态目标：硬上限时深压到 60、compact 请求压到 50、撞过墙的对话减半收紧。(3) 未识别 remote compact 请求（它带全量历史，是 magpie 反复失败的主因），现单独施压。

**0.4.0**：上游改为按**会话内轮数**限制（每会话 100 轮）。新增 `maxTurns` 轮次压缩。旧版「只换会话 id」在按轮数计数的策略下失效。

**0.3.0**：`sessionFields` 默认从删除改为 `replace`——把轮换会话 id 写进 `prompt_cache_key` / `session_id`。

**0.2.0**：未保存选项时默认启用 `xingchi`；剥离不再依赖 `ctx.protocol`；`session_id` 字段纳入处理。

## 原理（会话识别）

除轮次压缩外，中间件也会改写中转站用于识别会话的特征，覆盖不同实现：

- 系统提示词 / 第一条用户消息开头的 `[magpie-session:<id>]` 标记；
- Anthropic 请求 `metadata.user_id` 的 `__session_` 段（Claude Code 类）；
- 请求体 `prompt_cache_key` / `session_id` 字段（见上）。

这些标记每轮注入前会抹掉旧的，不随对话轮次堆积、不浪费 token。

被动的撞墙自愈仍在：流式事件或非流式回复里检出会话上限错误（错误码或中英文提示文本）后标记撞墙，下一个请求换新会话。

## 安装

```sh
magpie plugin add ./xingchi-session-keeper
```

## 配置（按供应商启用）

```sh
magpie plugin options xingchi-session-keeper '{"providers": {"xingchi": true}}'
```

```jsonc
{
  "providers": {
    "xingchi": true,          // 供应商 id，magpie:xingchi 也可以；"*" 对全部供应商启用
    "my-relay": { "maxTurns": 60, "maxRequests": 40 }  // 按供应商覆盖参数
  },
  "maxTurns": 65,             // 归档触发阈值（上游 100 就填 60–80；0 = 关闭）
  "keepRecent": 24,           // 原生保留的最近模型输出项数
  "dropReasoning": true,      // 归档时丢弃历史 reasoning（false 则只留可读摘要）
  "maxRequests": 80,          // 主动轮换阈值（按请求次数；0 = 关闭）
  "mark": "both",             // 标记位置：none / system / first-user / both
  "coolDownMs": 60000,        // 撞墙后的换会话窗口
  "sessionFields": "replace", // 会话字段改写：replace / strip / off
  "matchCodes": [],           // 额外的错误码匹配（默认已含 session/turn limit 等）
  "matchText": ""             // 额外的文本匹配（默认已含中英文「轮数/达到上限」提示）
}
```

供应商 id 在 magpie 的「供应商」页或 `magpie provider` 输出里查。改完从下一个请求起生效（magpie 每秒检查文件变化，或用 `magpie plugin options` 触发重载）。

## 观察效果

- magpie 日志里 `session-keeper: xingchi 已归档 N 条旧记录（保留 M 条消息…）并换新会话`；
- 设置 → 插件里能看到钩子调用次数、耗时和失败数；
- 中间件出错时请求按原样发送，绝不阻塞正常流量。

## 限制

- moejs 环境：无 fetch / 定时器，所有逻辑是纯同步计算（对延迟无影响，事件钩子微秒级）；
- 归档是本地 JSON 记录，没有模型摘要；旧内容仍在但不再是原生消息，行为不保证等价；
- 归档不显著省 token（文字仍在），只降「模型输出项」计数；
- 大量原生媒体或未完成工具无法安全归档时退回窗口截断（可能切开配对）；
- magpie 的 remote compact 请求会被压到 ≤50，摘要只覆盖最近轮次；归档后正常不用再 compact；
- 若仍在报错：把 `maxTurns` 降到 40 左右；连续撞墙时插件会自动减半收紧，一次会话里最多降到 8；
- 会话计数在 magpie 进程内存里，重启后从请求体标记恢复。

## 测试

```sh
cd xingchi-session-keeper && node --test test.mjs
```
