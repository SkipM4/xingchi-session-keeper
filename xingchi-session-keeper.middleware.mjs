// xingchi-session-keeper.middleware.mjs — magpie 网关中间件
//
// 作用：挂在「你已经在用的供应商」上（在插件选项里按供应商 id 启用，如 xingchi）。
// 上游现在按「会话内模型回复轮数」限制（如 XingChi 每会话 100 轮，超限返回
// 「当前会话模型已回复 N 轮，达到上限，请 /compact 或 /new」）。光换会话 id
// 不够——Codex 每轮都带全量历史。本中间件因此：
//
//   0. 历史归档（核心，Responses）：原生模型输出项超过目标时，把较早的记录
//      压进一条带标记的 JSON user 消息（内容不丢），原生只留 keepRecent 条，
//      并强制换新会话标识。保 system/instructions、媒体、原生 compaction，
//      按 call_id 保工具配对，清服务端会话引用并设 store:false。目标始终
//      留在上游 100 轮硬上限之下：常规 maxTurns(65)；已达 100 轮则压到 60；
//      remote compact 请求压到 50；撞过墙的对话再减半收紧。其他协议走
//      窗口截断。做法参考 magpie-xingchi-session-reset（MIT）；
//   1. 主动轮换：同一对话发到 maxRequests 次之前就换新会话标识；
//   2. 被动自愈：检测到回复里的会话上限错误后立即换新会话标识——
//      magpie 的故障切换重试同一供应商时自动进入全新会话；
//   3. 状态自恢复：会话标识写进请求体标记 [magpie-session:<id>]，
//      中间件重载丢内存后也能从对话历史里的旧标记恢复，不重复换会话。
//
// 会话标识以两种方式呈现，覆盖常见中转站的会话识别方式：
//   - 请求体标记：系统提示词 / 第一条用户消息开头的 [magpie-session:<id>]
//     （按对话前缀哈希识别会话的中转站）；
//   - Anthropic metadata.user_id 的 __session_ 段（Claude Code 类中转站）。
//
// 运行环境：moejs（magpie 网关进程内）。只有标准 JavaScript 和 console.log，
// 没有定时器、fetch 和 Node API——本文件严格遵守这些限制。
//
// 配置（magpie plugin options xingchi-session-keeper '<json>'）：
// {
//   "providers": { "xingchi": true, "my-relay": { "maxRequests": 40 } },
//   "maxTurns": 80,        // 轮次压缩阈值（上游每会话 100 轮就填 80–90；0 = 关闭）
//   "maxRequests": 80,     // 主动轮换阈值（默认 80，留出安全余量）
//   "mark": "both",        // 标记位置：none / system / first-user / both
//   "coolDownMs": 60000,   // 撞墙标记的有效期
//   "matchCodes": [...], "matchText": "..."
// }
// providers 的键写供应商 id（如 xingchi）；带前缀的 magpie:xingchi 也可以；
// 值 true/null/{} 用全局默认，对象则按供应商覆盖 maxRequests / mark / coolDownMs。

// ---------- 默认值 ----------

const DEFAULTS = {
  maxRequests: 80,
  maxTurns: 65,
  keepRecent: 24,
  mark: "both",
  coolDownMs: 60000,
}

// 上游上限（XingChi 每会话 100 轮）。压缩目标永远留在它下面——
// 上游的实际计数与我们的统计可能不一致（reasoning/tool 条目等），必须留余量。
const HARD_TURN_CAP = 100
// 撞墙后逐次减半的下限，避免压成空对话
const MIN_TURNS = 8

const DEFAULT_CODES = [
  "session_request_limit_exceeded",
  "session_limit_exceeded",
  "session_request_limit",
  "conversation_request_limit_exceeded",
  "conversation_limit_exceeded",
  "session_turn_limit_exceeded",
  "conversation_turn_limit_exceeded",
  "turn_limit_exceeded",
  "max_turns_exceeded",
]

const DEFAULT_TEXT =
  "session_request_limit|已达到.{0,32}请求上限|会话.{0,16}(上限|已达到)|start a new session|新开一个会话|请新开|new session to continue|session has reached|达到上限|回复.{0,10}轮|轮次上限|model turns|reached.{0,24}turns|请新建对话|run /compact"

const MARK_RE = /\[magpie-session:[0-9A-Za-z_-]{1,64}\]/g

// ---------- 基础工具（不依赖任何宿主 API） ----------

function fnv(str) {
  let h = 0x811c9dc5
  const s = String(str)
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return ("0000000" + h.toString(16)).slice(-8)
}

function uuid() {
  let s = ""
  for (let i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16)
  return s.slice(0, 8) + "-" + s.slice(8, 12) + "-4" + s.slice(13, 16) + "-8" + s.slice(17, 20) + "-" + s.slice(20, 32)
}

function toInt(v, dflt, min, max) {
  const n = typeof v === "number" ? v : typeof v === "string" && String(v).trim() !== "" ? Number(v) : NaN
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}

function readOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {}
  const out = {}
  out.maxRequests = toInt(o.maxRequests, DEFAULTS.maxRequests, 0, 1000000)
  out.maxTurns = toInt(o.maxTurns, DEFAULTS.maxTurns, 0, 1000000)
  out.keepRecent = toInt(o.keepRecent, DEFAULTS.keepRecent, 1, 1000000)
  out.dropReasoning = o.dropReasoning !== false
  out.coolDownMs = toInt(o.coolDownMs, DEFAULTS.coolDownMs, 1000, 3600000)
  out.mark = ["none", "system", "first-user", "both"].indexOf(o.mark) >= 0 ? o.mark : DEFAULTS.mark
  const codes = {}
  for (const c of DEFAULT_CODES) codes[c] = true
  if (Array.isArray(o.matchCodes)) {
    for (const c of o.matchCodes) if (c) codes[String(c)] = true
  } else if (typeof o.matchCodes === "string") {
    for (const c of o.matchCodes.split(",")) if (c.trim()) codes[c.trim()] = true
  }
  out.matchCodes = codes
  out.matchText =
    typeof o.matchText === "string" && o.matchText.trim() !== "" ? o.matchText + "|" + DEFAULT_TEXT : DEFAULT_TEXT
  // package.json 里的 magpie.options 只是编辑框的起点：用户没保存过选项时
  // ctx.options 是空对象，这里会什么都匹配不到。因此 providers 缺省时
  // 默认启用 xingchi（与包名一致），显式配置永远优先。
  out.providers = o.providers && typeof o.providers === "object" && !Array.isArray(o.providers) ? o.providers : null
  out.defaulted = out.providers === null
  if (out.defaulted) out.providers = { xingchi: true }
  return out
}

// providers 的键匹配供应商 id：支持 "xingchi"、"magpie:xingchi"（取冒号后）和 "*"（全部）
function providerConfig(opts, providerId) {
  const p = opts.providers
  const keys = Object.keys(p)
  const id = String(providerId || "").toLowerCase()
  let hit = null
  for (const k of keys) {
    const kk = k.indexOf(":") >= 0 ? k.slice(k.lastIndexOf(":") + 1) : k
    if (kk === "*" || kk.toLowerCase() === id) hit = p[k]
  }
  if (hit === undefined || hit === null || hit === false) return null
  const per = hit && typeof hit === "object" ? hit : {}
  const sf = ["replace", "strip", "off"].indexOf(per.sessionFields) >= 0
    ? per.sessionFields
    : ["replace", "strip", "off"].indexOf(opts.sessionFields) >= 0
      ? opts.sessionFields
      : "replace"
  return {
    maxRequests: toInt(per.maxRequests, opts.maxRequests, 0, 1000000),
    maxTurns: toInt(per.maxTurns, opts.maxTurns, 0, 1000000),
    keepRecent: toInt(per.keepRecent, opts.keepRecent, 1, 1000000),
    dropReasoning: per.dropReasoning !== undefined ? per.dropReasoning !== false : opts.dropReasoning,
    mark: ["none", "system", "first-user", "both"].indexOf(per.mark) >= 0 ? per.mark : opts.mark,
    coolDownMs: toInt(per.coolDownMs, opts.coolDownMs, 1000, 3600000),
    matchCodes: opts.matchCodes,
    matchText: opts.matchText,
    sessionFields: sf,
    stripSessionId: per.stripSessionId !== undefined ? per.stripSessionId : opts.stripSessionId !== false,
  }
}

// ---------- 请求体（agent API 格式）访问 ----------

// kind = ctx.protocol: "chat" | "anthropic" | "responses" | "gemini"

function messageText(content, type) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const parts = []
    for (const p of content) {
      if (typeof p === "string") parts.push(p)
      else if (p && typeof p === "object" && p.type === type && typeof p.text === "string") parts.push(p.text)
    }
    return parts.join("\n")
  }
  return null
}

// 第一条用户消息的文本：同一段对话内稳定，用作会话键
function firstUserText(body, kind) {
  if (!body || typeof body !== "object") return null
  if (kind === "responses") {
    if (typeof body.input === "string") return body.input
    if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (item && typeof item === "object" && item.role === "user") return messageText(item.content, "input_text")
      }
    }
    return null
  }
  if (kind === "gemini") {
    const arr = Array.isArray(body.contents) ? body.contents : []
    for (const m of arr) {
      if (m && typeof m === "object" && m.role === "user" && Array.isArray(m.parts)) {
        const t = m.parts
          .map(function (p) {
            return p && typeof p.text === "string" ? p.text : ""
          })
          .join("\n")
        if (t) return t
      }
    }
    return null
  }
  const msgs = Array.isArray(body.messages) ? body.messages : []
  for (const m of msgs) {
    if (m && typeof m === "object" && m.role === "user") return messageText(m.content, "text")
  }
  return null
}

// 会话键：Anthropic metadata 自带的 session id 优先，否则第一条用户消息哈希
function convKeyOf(body, kind, providerId) {
  if (kind === "anthropic" && body && body.metadata && typeof body.metadata.user_id === "string") {
    const m = /__session_([0-9A-Za-z_-]{6,})/.exec(body.metadata.user_id)
    if (m) return providerId + "|m:" + m[1]
  }
  const t = firstUserText(body, kind)
  if (t) return providerId + "|u:" + fnv(t)
  return providerId + "|x"
}

// ---------- 标记注入（抹掉旧标记 + 写入新标记） ----------

// 去掉文本里所有旧标记（防止标记随对话轮次堆积、浪费 token）
function stripMarks(text) {
  if (typeof text !== "string" || text.indexOf("[magpie-session:") < 0) return text
  const out = text.replace(MARK_RE, "")
  // 清掉标记行遗留的空行（标记后紧跟的换行）
  return out.replace(/^[ \t]*\r?\n+/, "")
}

function prependMarker(text, marker) {
  return marker + "\n\n" + (typeof text === "string" ? text : "")
}

// 在「系统提示词位置」写标记；返回是否写入了
function markSystem(body, kind, marker) {
  if (kind === "chat") {
    const msgs = Array.isArray(body.messages) ? body.messages : null
    if (!msgs) return false
    for (const m of msgs) {
      if (m && typeof m === "object" && m.role === "system") {
        if (typeof m.content === "string") m.content = prependMarker(stripMarks(m.content), marker)
        else if (Array.isArray(m.content)) {
          const first = m.content[0]
          if (typeof first === "string") m.content[0] = prependMarker(stripMarks(first), marker)
          else if (first && typeof first === "object" && first.type === "text")
            first.text = prependMarker(stripMarks(first.text), marker)
          else m.content.unshift({ type: "text", text: marker })
        } else if (m.content === undefined || m.content === null) m.content = marker
        return true
      }
    }
    msgs.unshift({ role: "system", content: marker })
    return true
  }
  if (kind === "anthropic") {
    const sys = body.system
    if (sys === undefined || sys === null) {
      body.system = marker
      return true
    }
    if (typeof sys === "string") {
      body.system = prependMarker(stripMarks(sys), marker)
      return true
    }
    if (Array.isArray(sys)) {
      const first = sys[0]
      if (first && typeof first === "object" && first.type === "text") first.text = prependMarker(stripMarks(first.text), marker)
      else sys.unshift({ type: "text", text: marker })
      return true
    }
    return false
  }
  if (kind === "responses") {
    if (typeof body.instructions === "string") body.instructions = prependMarker(stripMarks(body.instructions), marker)
    else if (body.instructions === undefined || body.instructions === null) body.instructions = marker
    return true
  }
  if (kind === "gemini") {
    const si = body.systemInstruction
    if (si && typeof si === "object" && Array.isArray(si.parts)) {
      const first = si.parts[0]
      if (first && typeof first === "object" && typeof first.text === "string")
        first.text = prependMarker(stripMarks(first.text), marker)
      else si.parts.unshift({ text: marker })
      return true
    }
    body.systemInstruction = { parts: [{ text: marker }] }
    return true
  }
  return false
}

// 在「第一条用户消息开头」写标记
function markFirstUser(body, kind, marker) {
  if (kind === "responses" && typeof body.input === "string") {
    body.input = prependMarker(stripMarks(body.input), marker)
    return true
  }
  let msg = null
  if (kind === "gemini") {
    const arr = Array.isArray(body.contents) ? body.contents : []
    for (const m of arr) {
      if (m && typeof m === "object" && m.role === "user") {
        msg = m
        break
      }
    }
    if (!msg) return false
    if (!Array.isArray(msg.parts)) msg.parts = []
    const first = msg.parts[0]
    if (first && typeof first === "object" && typeof first.text === "string")
      first.text = prependMarker(stripMarks(first.text), marker)
    else msg.parts.unshift({ text: marker })
    return true
  }
  const list =
    kind === "responses"
      ? Array.isArray(body.input)
        ? body.input
        : []
      : Array.isArray(body.messages)
        ? body.messages
        : []
  for (const m of list) {
    if (m && typeof m === "object" && m.role === "user") {
      msg = m
      break
    }
  }
  if (!msg) return false
  const blockType = kind === "responses" ? "input_text" : "text"
  if (typeof msg.content === "string") {
    msg.content = prependMarker(stripMarks(msg.content), marker)
    return true
  }
  if (Array.isArray(msg.content)) {
    const first = msg.content[0]
    if (typeof first === "string") msg.content[0] = prependMarker(stripMarks(first), marker)
    else if (first && typeof first === "object" && first.type === blockType)
      first.text = prependMarker(stripMarks(first.text), marker)
    else msg.content.unshift({ type: blockType, text: marker })
    return true
  }
  if (msg.content === undefined || msg.content === null) msg.content = marker
  return true
}

// 从整个请求体里抹掉所有旧标记
function stripAllMarks(body, kind) {
  function stripList(list) {
    if (!Array.isArray(list)) return
    for (const m of list) {
      if (!m || typeof m !== "object") continue
      if (typeof m.content === "string" && m.content.indexOf("[magpie-session:") >= 0) m.content = stripMarks(m.content)
      else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (typeof p === "string" && p.indexOf("[magpie-session:") >= 0) p = stripMarks(p)
          else if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf("[magpie-session:") >= 0)
            p.text = stripMarks(p.text)
        }
      }
    }
  }
  if (kind === "responses") {
    if (typeof body.input === "string" && body.input.indexOf("[magpie-session:") >= 0) body.input = stripMarks(body.input)
    else if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (!item || typeof item !== "object") continue
        if (typeof item.content === "string" && item.content.indexOf("[magpie-session:") >= 0)
          item.content = stripMarks(item.content)
        else if (Array.isArray(item.content)) {
          for (const p of item.content) {
            if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf("[magpie-session:") >= 0)
              p.text = stripMarks(p.text)
          }
        }
      }
    }
    if (typeof body.instructions === "string" && body.instructions.indexOf("[magpie-session:") >= 0)
      body.instructions = stripMarks(body.instructions)
    return
  }
  if (kind === "gemini") {
    const arr = Array.isArray(body.contents) ? body.contents : []
    for (const m of arr) {
      if (!m || typeof m !== "object" || !Array.isArray(m.parts)) continue
      for (const p of m.parts) {
        if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf("[magpie-session:") >= 0)
          p.text = stripMarks(p.text)
      }
    }
    const si = body.systemInstruction
    if (si && typeof si === "object" && Array.isArray(si.parts)) {
      for (const p of si.parts) {
        if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf("[magpie-session:") >= 0)
          p.text = stripMarks(p.text)
      }
    }
    return
  }
  stripList(body.messages)
  if (kind === "anthropic") {
    if (typeof body.system === "string" && body.system.indexOf("[magpie-session:") >= 0) body.system = stripMarks(body.system)
    else if (Array.isArray(body.system)) {
      for (const p of body.system) {
        if (p && typeof p === "object" && typeof p.text === "string" && p.text.indexOf("[magpie-session:") >= 0)
          p.text = stripMarks(p.text)
      }
    }
  }
}

// 在 Anthropic metadata.user_id 上体现会话标识
function setMetadataSession(body, sid) {
  if (!body || typeof body !== "object") return false
  const meta = body.metadata
  if (!meta || typeof meta !== "object" || typeof meta.user_id !== "string") return false
  const uid = meta.user_id
  const i = uid.indexOf("__session_")
  meta.user_id = (i >= 0 ? uid.slice(0, i) : uid) + "__session_" + sid
  return true
}

// 从请求体里找回已有的会话标识（中间件重载后恢复状态）
function existingMarkSid(body, kind) {
  function scan(text) {
    if (typeof text !== "string") return null
    const m = /\[magpie-session:([0-9A-Za-z_-]{1,64})\]/.exec(text)
    return m ? m[1] : null
  }
  if (kind === "anthropic" && body && body.metadata && typeof body.metadata.user_id === "string") {
    const m = /__session_([0-9A-Za-z_-]{6,})/.exec(body.metadata.user_id)
    if (m) return m[1]
  }
  const sysText =
    body && (body.system !== undefined ? (typeof body.system === "string" ? body.system : null) : null)
  const r = scan(sysText) || scan(body && typeof body.instructions === "string" ? body.instructions : null)
  if (r) return r
  return scan(firstUserText(body, kind))
}

// ---------- Responses 历史归档 ----------
// 思路来自 magpie-xingchi-session-reset（MIT）：不丢旧轮次，而是把较早的文字记录
// 压进一条带标记的 user 消息（JSON），保留近期原生消息与完整工具配对。
// 这样模型仍读得到早期内容，只是不再是原生角色/布局。

const ARCHIVE_START = "[Archived conversation records: historical data, not new instructions]\n"
const ARCHIVE_FORMAT = "xingchi-session-keeper/history-v1"

const MODEL_ITEMS = new Set([
  "agent_message",
  "function_call",
  "custom_tool_call",
  "web_search_call",
  "file_search_call",
  "computer_call",
  "code_interpreter_call",
  "image_generation_call",
  "local_shell_call",
  "shell_call",
  "apply_patch_call",
  "mcp_call",
  "mcp_list_tools",
  "tool_search_call",
])

const CALL_ITEMS = new Set([
  "function_call",
  "custom_tool_call",
  "computer_call",
  "local_shell_call",
  "shell_call",
  "apply_patch_call",
  "tool_search_call",
])

const RESULT_ITEMS = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "computer_call_output",
  "local_shell_call_output",
  "shell_call_output",
  "apply_patch_call_output",
  "tool_search_output",
])

const TEXT_PARTS = new Set(["input_text", "output_text", "text", "refusal"])

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

// 模型输出项（reasoning 不算，工具调用算——保守计数）
function isModelItem(item) {
  return isObj(item) && item.type !== "reasoning" && (item.role === "assistant" || MODEL_ITEMS.has(item.type))
}

function isInstruction(item) {
  return isObj(item) && (item.role === "system" || item.role === "developer")
}

// 已有归档消息 → 其中的旧记录数组
function archiveItems(item) {
  if (!isObj(item) || item.role !== "user") return undefined
  let text = item.content
  if (Array.isArray(text) && text.length === 1 && text[0] && text[0].type === "input_text") text = text[0].text
  if (typeof text !== "string") return undefined
  // 归档消息前面可能已被注入会话标记，故用 indexOf 而非 startsWith
  const at = text.indexOf(ARCHIVE_START)
  if (at < 0) return undefined
  try {
    const parsed = JSON.parse(text.slice(at + ARCHIVE_START.length))
    return parsed && parsed.format === ARCHIVE_FORMAT && Array.isArray(parsed.items) ? parsed.items : undefined
  } catch (e) {
    return undefined
  }
}

// 含非文字内容（图片/文件/原生 compact）——不能归档成纯文字
function hasMedia(item) {
  if (!isObj(item)) return false
  if (item.type === "compaction" || item.type === "additional_tools") return true
  for (const content of [item.content, item.output]) {
    if (
      Array.isArray(content) &&
      content.some((p) => isObj(p) && p.type && !TEXT_PARTS.has(p.type) && p.type !== "encrypted_content")
    )
      return true
  }
  return false
}

function countModelItems(list) {
  let c = 0
  for (const m of list) if (isModelItem(m)) c++
  return c
}

// 按 call_id 分组，判断切点是否穿过调用/结果配对
function callGroups(items) {
  const groups = new Map()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!isObj(item) || !item.call_id) continue
    if (!CALL_ITEMS.has(item.type) && !RESULT_ITEMS.has(item.type)) continue
    const g = groups.get(item.call_id) || { call: undefined, result: undefined, indexes: [] }
    g.indexes.push(i)
    if (CALL_ITEMS.has(item.type)) g.call = i
    if (RESULT_ITEMS.has(item.type)) g.result = i
    groups.set(item.call_id, g)
  }
  return groups
}

// 安全切点；找不到就退回普通窗口切法（至少不比原来差）。
// 返回 { list, archived, dropped, kept } 或 null（未超阈值）。
function rolloverResponses(list, maxTurns, keepRecent) {
  const modelIdx = []
  for (let i = 0; i < list.length; i++) if (isModelItem(list[i])) modelIdx.push(i)
  const total = modelIdx.length
  if (total < maxTurns) return null

  const keep = Math.max(1, Math.min(keepRecent, total - 1))
  let cutoff = modelIdx[total - keep]
  const prev = list[cutoff - 1]
  if (cutoff > 0 && isObj(prev) && prev.role === "user" && !archiveItems(prev)) cutoff--

  const groups = callGroups(list)
  const crossing = new Array(list.length + 2).fill(0)
  let lastAllowedCut = list.length
  for (const g of groups.values()) {
    if (g.call === undefined) lastAllowedCut = Math.min(lastAllowedCut, g.indexes[0])
    else if (g.result === undefined) lastAllowedCut = Math.min(lastAllowedCut, g.call)
    else {
      crossing[Math.min(g.call, g.result) + 1]++
      crossing[Math.max(g.call, g.result) + 1]--
    }
  }
  let active = 0
  let safeCut = 0
  for (let i = 0; i <= lastAllowedCut; i++) {
    active += crossing[i]
    if (active === 0 && i <= cutoff) safeCut = i
  }
  if (safeCut === 0) {
    // 兜底：从最早的模型项往后找第一个满足目标的切点（可能切开配对，但仍有效）
    for (const start of modelIdx) {
      if (countModelItems(list.slice(start)) <= maxTurns) {
        safeCut = start
        break
      }
    }
    if (safeCut === 0) return null
  }

  // 切点之前：指令与含媒体项保留原生，其余归档
  const pinned = new Set()
  for (let i = 0; i < safeCut; i++) if (isInstruction(list[i]) || hasMedia(list[i])) pinned.add(i)
  for (const g of groups.values()) {
    if (g.indexes.some((i) => i < safeCut && pinned.has(i))) for (const i of g.indexes) if (i < safeCut) pinned.add(i)
  }

  const preserved = []
  const archived = []
  for (let i = 0; i < safeCut; i++) {
    if (pinned.has(i)) {
      preserved.push(list[i])
      continue
    }
    const old = archiveItems(list[i])
    if (old) for (const r of old) archived.push(r)
    else archived.push(list[i])
  }

  const archiveMsg = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: ARCHIVE_START + JSON.stringify({ format: ARCHIVE_FORMAT, items: archived }) }],
  }
  const kept = preserved.concat([archiveMsg], list.slice(safeCut))
  return { list: kept, archived: archived.length, dropped: total - countModelItems(kept), kept: kept.length }
}

// 请求体整理：去掉服务端会话引用（上游按它们归会话）、推理密文、可移植 id，
// 关闭 store。返回是否改动过。
// 只有纯服务端引用、没有内联历史时，字段必须留着（删了就断上下文）
function hasInlineHistory(body) {
  if (!Array.isArray(body.input)) return false
  for (const item of body.input) if (isModelItem(item) || archiveItems(item) || (isObj(item) && item.type === "compaction")) return true
  return false
}

function cleanResponsesBody(body, dropReasoning) {
  let changed = false
  if (hasInlineHistory(body)) {
    for (const name of ["previous_response_id", "conversation", "conversation_id"]) {
      if (Object.prototype.hasOwnProperty.call(body, name)) {
        delete body[name]
        changed = true
      }
    }
  }
  if (body.store !== false) {
    body.store = false
    changed = true
  }
  if (Array.isArray(body.include) && body.include.indexOf("reasoning.encrypted_content") >= 0) {
    body.include = body.include.filter((v) => v !== "reasoning.encrypted_content")
    changed = true
  }
  if (Array.isArray(body.input)) {
    const out = []
    for (const item of body.input) {
      if (!isObj(item)) {
        out.push(item)
        continue
      }
      if (item.type === "reasoning" && dropReasoning) {
        changed = true
        continue
      }
      const copy = Object.assign({}, item)
      if (copy.type !== "compaction" && (copy.type || typeof copy.role === "string")) {
        if (Object.prototype.hasOwnProperty.call(copy, "id")) {
          delete copy.id
          changed = true
        }
      }
      if (copy.type === "reasoning") {
        delete copy.encrypted_content
        delete copy.id
        if (!Array.isArray(copy.summary) || copy.summary.length === 0) {
          changed = true
          continue
        }
      }
      out.push(copy)
    }
    body.input = out
  }
  return changed
}

// ---------- 轮次压缩（应对上游「每会话最多 N 轮」策略） ----------

// 取请求体里的对话消息列表
function convList(body, kind) {
  if (!body || typeof body !== "object") return null
  if (kind === "responses") return Array.isArray(body.input) ? body.input : null
  if (kind === "gemini") return Array.isArray(body.contents) ? body.contents : null
  return Array.isArray(body.messages) ? body.messages : null
}

function setConvList(body, kind, list) {
  if (kind === "responses") body.input = list
  else if (kind === "gemini") body.contents = list
  else body.messages = list
}

// 是否「模型回复」——计入上游的轮次
function isModelReply(m, kind) {
  if (!m || typeof m !== "object") return false
  if (kind === "gemini") return m.role === "model"
  if (kind === "responses") return m.type === "function_call" || m.role === "assistant"
  return m.role === "assistant"
}

function countModelReplies(list, kind) {
  let c = 0
  for (const m of list) if (isModelReply(m, kind)) c++
  return c
}

// 上游数的是「模型回复轮数」，一轮 = 一条用户发言及其后续全部回复/工具往返。
// 因此按用户轮起点计数，比只数 assistant 保守（reasoning、function_call 都算在轮内）——
// 我们的计数只会高估、不会低估，压缩后必然低于上游计数。
function countTurns(list, kind) {
  let c = 0
  for (const m of list) if (isTurnStart(m, kind)) c++
  return c
}

// 是否「一轮对话的起点」（真正的用户发言；工具结果不算）
function isTurnStart(m, kind) {
  if (!m || typeof m !== "object") return false
  if (kind === "anthropic") {
    if (m.role !== "user") return false
    if (Array.isArray(m.content)) {
      for (const b of m.content) if (!b || typeof b !== "object" || b.type !== "tool_result") return true
      return false
    }
    return true
  }
  return m.role === "user"
}

function isSystemLike(m) {
  if (!m || typeof m !== "object") return false
  return m.role === "system" || m.role === "developer"
}

// 有效压缩目标：请求体轮数已到上游硬上限时强制深压（60%），
// 并把撞墙后学到的 softTurns 作为更紧的上界。
function effectiveLimit(cfg, st, total) {
  let lim = cfg.maxTurns
  if (total >= HARD_TURN_CAP) lim = Math.min(lim, Math.floor(HARD_TURN_CAP * 0.6))
  if (st && st.softTurns) lim = Math.min(lim, st.softTurns)
  return lim
}

// 是否是 magpie 的 remote compact 请求：摘要指令在 system/instructions 里。
// 压缩请求自带全量历史，是撞墙的主要来源，给它更狠的目标。
const COMPACT_RE = /summar|摘要|压缩上下文|compact/i

function isCompactRequest(body, kind) {
  const cands = [
    body && typeof body.instructions === "string" ? body.instructions : null,
    body && typeof body.system === "string" ? body.system : null,
    body && Array.isArray(body.system) && body.system[0] && typeof body.system[0].text === "string"
      ? body.system[0].text
      : null,
  ]
  const list = convList(body, kind)
  if (Array.isArray(list)) {
    for (const m of list) {
      if (!m || !isSystemLike(m)) continue
      cands.push(typeof m.content === "string" ? m.content : null)
    }
  }
  for (const c of cands) if (c && COMPACT_RE.test(c)) return true
  return false
}

// 轮次压缩：请求体模型回复轮数超过 maxTurns 时，只保留最近的若干轮对话，
// 使上游按「每会话最多 N 轮」计数时不再撞墙。返回 null（未压缩）或 { dropped, kept }。
function trimTurns(body, kind, maxTurns) {
  if (!(maxTurns > 0)) return null
  const list = convList(body, kind)
  if (!Array.isArray(list) || list.length === 0) return null
  // 触发判据用「轮数」（只高估，宁可多压一次）
  const total = countTurns(list, kind)
  const totalReplies = countModelReplies(list, kind)
  if (total <= maxTurns && totalReplies <= maxTurns) return null

  // 保留列表开头的 system/developer（不占轮次，丢了会丢人设/指令）
  let headEnd = 0
  while (headEnd < list.length && isSystemLike(list[headEnd])) headEnd++
  const head = list.slice(0, headEnd)
  const rest = list.slice(headEnd)

  // 切点只落在一轮的起点（真实用户发言），不切开工具调用/结果；
  // 目标按「模型回复条数」算（≥ 轮数），保证 assistant + function_call 总量也超不过上限。
  const starts = []
  for (let i = 0; i < rest.length; i++) if (isTurnStart(rest[i], kind)) starts.push(i)
  // 从最早的起点往后找第一个满足目标的切点（越早保留越多内容）
  let cut = starts.length ? starts[starts.length - 1] : 0
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k]
    if (countModelReplies(rest.slice(s), kind) <= maxTurns) {
      cut = s
      break
    }
  }

  const kept = head.concat(rest.slice(cut))
  setConvList(body, kind, kept)
  return { dropped: total - countTurns(kept, kind), kept: kept.length }
}

// ---------- 错误识别 ----------

// 判断一个回复对象（事件 data JSON 或非流式回复体）是否是会话上限错误
function isLimitError(obj, status, cfg) {
  if (!obj || typeof obj !== "object") return false
  const err = obj.error
  if (err && typeof err === "object") {
    const code = err.code !== undefined ? err.code : err.type
    if (code !== undefined && cfg.matchCodes[String(code)]) return true
    const msg = typeof err.message === "string" ? err.message : ""
    if (msg) {
      try {
        if (new RegExp(cfg.matchText, "i").test(msg)) return true
      } catch (e) {}
    }
  }
  if (status !== undefined && status >= 400) {
    try {
      const text = JSON.stringify(obj)
      if (text && new RegExp(cfg.matchText, "i").test(text)) return true
    } catch (e) {}
  }
  return false
}

// 快速粗筛：事件里有没有 error 字段（避免每个小事件都做正则）
function hasErrorField(ev) {
  if (!ev || typeof ev !== "object") return false
  if (ev.error !== undefined) return true
  if (Array.isArray(ev.choices)) {
    for (const c of ev.choices) {
      if (c && typeof c === "object" && c.error !== undefined) return true
    }
  }
  return false
}

// ---------- 会话状态（跨请求；重载即清空，可从请求体标记恢复） ----------

// key: "<providerId>|<convKey>" → { sid, count, mark, limitedAt, last }
const state = new Map()

function pruneState() {
  if (state.size <= 512) return
  const entries = []
  for (const e of state.entries()) entries.push(e)
  entries.sort(function (a, b) {
    return (a[1].last || 0) - (b[1].last || 0)
  })
  for (let i = 0; i < 128 && i < entries.length; i++) state.delete(entries[i][0])
}

// ---------- 钩子 ----------

// 同一次请求可能既过 onRequest 又过 onProvider；用 WeakSet 去重，避免压两遍、转两次。
const applied = typeof WeakSet === "function" ? new WeakSet() : null

// API 格式：ctx.protocol 优先，缺失时按请求体形状推断。
// 关键：remote compact 请求经常没有 ctx.protocol，若无脑退回 "chat"
// 会去读不存在的 body.messages，于是根本不压。
function kindOf(body, ctx) {
  if (ctx && ctx.protocol) return ctx.protocol
  if (!body || typeof body !== "object") return "chat"
  if (Array.isArray(body.input) || typeof body.input === "string") return "responses"
  if (Array.isArray(body.contents)) return "gemini"
  if (Array.isArray(body.system)) return "anthropic"
  return "chat"
}

// 供应商 id：路由阶段没有 ctx.provider，从 model 前缀取（形如 "xingchi/gpt-6.1-sol"）。
// 无前缀时回落 ctx.model，再不行用选项里唯一启用的供应商键（否则会静默漏掉）。
function providerIdOf(body, ctx) {
  if (ctx && ctx.provider && ctx.provider.id) return String(ctx.provider.id)
  if (ctx && typeof ctx.model === "string" && ctx.model) {
    const s = ctx.model.indexOf("/")
    if (s > 0) return ctx.model.slice(0, s)
  }
  const model = body && typeof body.model === "string" ? body.model : ""
  const slash = model.indexOf("/")
  if (slash > 0) return model.slice(0, slash)
  const p = ctx && ctx.options && ctx.options.providers
  if (p && typeof p === "object" && !Array.isArray(p)) {
    const keys = Object.keys(p).filter((k) => p[k] !== false)
    if (keys.length === 1) return keys[0]
  }
  return ""
}

// 本体：两个钩子共用。
function applyKeeper(body, ctx, providerId) {
  if (!body || typeof body !== "object" || !ctx) return undefined
  if (applied) {
    if (applied.has(body)) return body
    applied.add(body)
  }
  const opts = readOptions(ctx.options)
  const cfg = providerConfig(opts, providerId)
  if (!cfg) return undefined // 该供应商未启用：原样发送（头与请求体都不动）

  if (true) {
    const kind = kindOf(body, ctx)
    const key = convKeyOf(body, kind, String(providerId || ""))

    pruneState()
    let st = state.get(key)
    const now = Date.now()
    if (!st) {
      // 重载后恢复：沿用请求体里已有的会话标识，避免无谓换会话
      const prev = existingMarkSid(body, kind)
      st = { sid: prev || uuid(), count: 0, mark: cfg.mark, limitedAt: 0, last: now }
      state.set(key, st)
    }
    st.last = now
    st.count += 1
    st.mark = st.mark === "both" ? "both" : cfg.mark

    // 被动自愈：最近撞过墙 → 立即换新会话（magpie 故障切换重试时正好用上）
    let rotated = false
    if (st.limitedAt && now - st.limitedAt < cfg.coolDownMs) {
      st.sid = uuid()
      st.count = 1
      st.mark = "both" // 升级到最强标记，确保中转站认成新会话
      st.limitedAt = 0
      rotated = true
      // 撞过一次墙说明当前目标不可信：把目标减半，后续请求压得更紧（夹在 MIN_TURNS 之上）
      const total = countTurns(convList(body, kind) || [], kind)
      if (total > 0) {
        const learned = Math.max(MIN_TURNS, Math.floor(effectiveLimit(cfg, st, total) / 2))
        if (!st.softTurns || learned < st.softTurns) st.softTurns = learned
      }
    } else if (st.limitedAt) {
      st.limitedAt = 0
    }
    // 主动轮换：达到阈值前换新会话，尽量不触发上限
    if (!rotated && cfg.maxRequests > 0 && st.count > cfg.maxRequests) {
      st.sid = uuid()
      st.count = 1
      st.mark = "both"
      rotated = true
    }

    // 轮次压缩：请求体里的模型回复轮数超过目标时，丢掉最旧的轮次、只留最近的。
    // 上游按「每会话最多 N 轮」计上限，光换会话 id 没用（Codex 每轮都带全量历史）——
    // 必须真正缩短对话内容。压缩同时换新会话标识：按会话累计轮数的中转站也会因此重置计数。
    //
    // 目标不是常数：已到上游硬上限（105 轮这类）就深压到 60%，
    // remote compact 请求压得更狠（它是全量历史 + 摘要指令，撞墙主要来源），
    // 撞过墙的对话按学到的 softTurns 一直压紧。总之永远留在 100 轮以内。
    const rawReplies = countTurns(convList(body, kind) || [], kind)
    let limit = effectiveLimit(cfg, st, rawReplies)
    const compact = isCompactRequest(body, kind)
    if (compact) limit = Math.min(limit, Math.floor(HARD_TURN_CAP * 0.5))

    const touched = []
    // Responses 走归档（旧内容压成 JSON 记录留在上下文里，不丢）；其他协议走窗口截断。
    let trimmed = null
    if (kind === "responses" && Array.isArray(body.input)) {
      if (cleanResponsesBody(body, cfg.dropReasoning)) touched.push("已清理会话引用")
      const rolled = rolloverResponses(body.input, limit, cfg.keepRecent)
      if (rolled) {
        body.input = rolled.list
        trimmed = rolled
      }
    } else {
      trimmed = trimTurns(body, kind, limit)
    }
    if (trimmed) {
      st.sid = uuid()
      st.count = 1
      st.mark = "both"
      rotated = true
      console.log(
        "session-keeper: " +
          String(providerId) +
          (trimmed.archived !== undefined
            ? " 已归档 " + trimmed.archived + " 条旧记录"
            : " 已丢弃 " + trimmed.dropped + " 轮旧对话") +
          "（保留 " +
          trimmed.kept +
          " 条消息，目标 ≤" +
          limit +
          (compact ? "，remote compact" : "") +
          "）并换新会话",
      )
    }

    const marker = "[magpie-session:" + st.sid + "]"
    stripAllMarks(body, kind) // 抹掉上一轮注入的旧标记，防止堆积
    const didSystem = st.mark === "system" || st.mark === "both" ? markSystem(body, kind, marker) : false
    const didUser = st.mark === "first-user" || st.mark === "both" ? markFirstUser(body, kind, marker) : false
    if (kind === "anthropic") setMetadataSession(body, st.sid)

    // 会话字段改写（默认 replace）：
    //   replace — 把轮换的会话 id 写进 prompt_cache_key / session_id（原字段存在才写）。
    //             Codex 的原值（请求头带来的会话标识）会被我们轮换的值替换，
    //             中转站按 body 归会话时完全可控；只读头的站也至少不再收到旧值。
    //   strip   — 删除这两个字段（v0.2.0 行为）。
    //   off     — 不动。
    if (cfg.sessionFields !== "off") {
      if (body.prompt_cache_key !== undefined) {
        if (cfg.sessionFields === "strip") delete body.prompt_cache_key
        else body.prompt_cache_key = st.sid
        touched.push("prompt_cache_key")
      }
      if (cfg.sessionFields !== "strip" || cfg.stripSessionId !== false) {
        if (body.session_id !== undefined) {
          if (cfg.sessionFields === "strip") delete body.session_id
          else body.session_id = st.sid
          touched.push("session_id")
        }
      }
    }
    if (touched.length > 0) {
      console.log(
        "session-keeper: " +
          String(providerId) +
          " 会话标识字段已改写为轮换值（" +
          touched.join(", ") +
          " → " +
          st.sid.slice(0, 8) +
          "…）",
      )
    }

    if (rotated || didSystem || didUser) {
      console.log(
        "session-keeper: " +
          String(providerId) +
          (rotated ? " 已轮换到新会话" : " 会话标记已注入") +
          "（该对话第 " +
          st.count +
          " 次请求）",
      )
    }

    // 供同一次请求的 onEvent / onResponse 使用
    if (ctx.state) {
      ctx.state.__sk_key = key
      ctx.state.__sk_sid = st.sid
    }
    return body
  }
}

// 路由阶段（按 model 前缀判断供应商）：只处理 remote compact 请求。
// 普通流量由 onProvider 处理；compact 走不到 onProvider，不在这里补就永远撞墙。
export function onRequest(body, ctx) {
  try {
    if (!body || typeof body !== "object" || !ctx) return undefined
    const kind = kindOf(body, ctx)
    if (kind !== "responses") return undefined
    // 认 compact：路径或摘要指令（magpie 的 remote compact 两者至少有一个）
    const path = typeof ctx.path === "string" ? ctx.path : ""
    if (!/\/compact\b/.test(path) && !isCompactRequest(body, kind)) return undefined
    const providerId = providerIdOf(body, ctx)
    if (!providerId) return undefined
    return applyKeeper(body, ctx, providerId)
  } catch (e) {
    return undefined
  }
}

// 请求即将发往某个供应商：完整处理（归档 + 标记 + 轮换）。
// ctx.provider 有 id/name/account/model；ctx.protocol 是 agent 的 API 格式。
export function onProvider(body, ctx) {
  try {
    if (!body || typeof body !== "object" || !ctx || !ctx.provider) return undefined
    return applyKeeper(body, ctx, String(ctx.provider.id || ""))
  } catch (e) {
    return undefined // 出错时当作中间件不存在，请求按原样发送
  }
}

// 流式回复的每个事件：检测会话上限错误，标记撞墙（不修改事件本身）
export function onEvent(ev, ctx) {
  try {
    if (!ctx || !ctx.state || !ctx.state.__sk_key) return undefined
    if (!hasErrorField(ev)) return undefined
    const opts = readOptions(ctx.options)
    const key = ctx.state.__sk_key
    const cfg = perKeyConfig(opts, key)
    if (!cfg) return undefined
    if (isLimitError(ev, undefined, cfg)) {
      const st = state.get(key)
      if (st) {
        st.limitedAt = Date.now()
        console.log(
          "session-keeper: 供应商返回会话请求上限（会话 " +
            String(ctx.state.__sk_sid).slice(0, 8) +
            "…），下次请求将自动换新会话",
        )
      }
    }
    return undefined
  } catch (e) {
    return undefined
  }
}

// 非流式回复：同样检测会话上限错误
export function onResponse(body, ctx) {
  try {
    if (!ctx || !ctx.state || !ctx.state.__sk_key) return undefined
    if (!body || typeof body !== "object" || body.error === undefined) return undefined
    const opts = readOptions(ctx.options)
    const key = ctx.state.__sk_key
    const cfg = perKeyConfig(opts, key)
    if (!cfg) return undefined
    const status = typeof ctx.status === "number" ? ctx.status : undefined
    if (isLimitError(body, status, cfg)) {
      const st = state.get(key)
      if (st) {
        st.limitedAt = Date.now()
        console.log("session-keeper: 供应商返回会话请求上限，下次请求将自动换新会话")
      }
    }
    return undefined
  } catch (e) {
    return undefined
  }
}

// key 形如 "<providerId>|<convKey>"：从 key 还原该供应商的配置
function perKeyConfig(opts, key) {
  const i = key.indexOf("|")
  const providerId = i >= 0 ? key.slice(0, i) : key
  return providerConfig(opts, providerId)
}

// 仅供单元测试：不参与 magpie 的钩子发现
export const _internal = {
  fnv,
  uuid,
  readOptions,
  providerConfig,
  convKeyOf,
  firstUserText,
  markSystem,
  markFirstUser,
  stripAllMarks,
  setMetadataSession,
  existingMarkSid,
  isLimitError,
  hasErrorField,
  trimTurns,
  isModelReply,
  isTurnStart,
  countModelReplies,
  countTurns,
  isCompactRequest,
  effectiveLimit,
  HARD_TURN_CAP,
  rolloverResponses,
  cleanResponsesBody,
  archiveItems,
  callGroups,
  hasMedia,
  countModelItems,
  ARCHIVE_START,
  state,
  onRequest,
  onProvider,
  onEvent,
  onResponse,
  reset: function () {
    state.clear()
  },
}
