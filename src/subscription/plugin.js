import { validateResolvedSource } from "./src/source-policy.js"
import { convertTexts } from "./engine.generated.js"
const LIMIT = 1024 * 1024
const CSP_API = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
const secure = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": CSP_API,
  "Strict-Transport-Security": "max-age=15552000",
}
const rate = new Map()
let lastPrune = 0
function json(body, status = 200, extra = {}) {
  return Response.json(body, { status, headers: { ...secure, ...extra } })
}
// Cloudflare rejects timers and I/O in the global scope, so prune lazily per request.
function prune(map, window, now) {
  for (const [host, x] of map) if (now - x.start > window) map.delete(host)
}
// Buckets are keyed by client address, and an isolate only holds a fixed slice of
// memory, so the table is capped. Once a table is full an unknown address fails
// closed (429) instead of growing the map; keeping live buckets on eviction would
// hand an attacker a way to reset other callers' quotas.
function bucket(map, host, { quota, window, cap }) {
  const x = map.get(host)
  if (x && Date.now() - x.start < window) {
    x.n += 1
    return x.n <= quota
  }
  if (!x && map.size >= cap) return false
  map.set(host, { start: Date.now(), n: 1 })
  return 1 <= quota
}
const RATE_WINDOW = 60000,
  RATE_QUOTA = 20,
  RATE_MAX_BUCKETS = 20000
function limited(host) {
  const now = Date.now()
  if (now - lastPrune > RATE_WINDOW) {
    prune(rate, RATE_WINDOW, now)
    lastPrune = now
  }
  return bucket(rate, host, {
    quota: RATE_QUOTA,
    window: RATE_WINDOW,
    cap: RATE_MAX_BUCKETS,
  })
}
const PUBLISH_MAX = 2 * 1024 * 1024
const PUBLISH_WINDOW = 5 * 60 * 1000
const PUBLISH_QUOTA = 15
const PUBLISH_MAX_BUCKETS = 1000
const PLUGIN_TOKEN_HASH =
  "6c7ccb3018fd066d9a7111bbcd91cdb88bb682a3f08b4938c428caf0ff8a9d67"
const TARGETS = new Set(["Surge", "Mihomo"])
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
const publishRate = new Map()
let lastPublishPrune = 0
function publishLimited(host) {
  const now = Date.now()
  if (now - lastPublishPrune > PUBLISH_WINDOW) {
    prune(publishRate, PUBLISH_WINDOW, now)
    lastPublishPrune = now
  }
  return bucket(publishRate, host, {
    quota: PUBLISH_QUOTA,
    window: PUBLISH_WINDOW,
    cap: PUBLISH_MAX_BUCKETS,
  })
}
// 256 is not a multiple of 62, so bytes >= limit are rejected rather than folded in.
function randomToken() {
  const limit = Math.floor(256 / ALPHABET.length) * ALPHABET.length
  let out = ""
  while (out.length < 22) {
    const buf = new Uint8Array(24)
    crypto.getRandomValues(buf)
    for (const b of buf) {
      if (b < limit && out.length < 22) out += ALPHABET[b % ALPHABET.length]
    }
  }
  return out
}
async function sha256Hex(value) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  )
  let out = ""
  for (const b of digest) out += b.toString(16).padStart(2, "0")
  return out
}
function equalHex(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    a.length !== 64 ||
    b.length !== 64
  )
    return false
  let diff = 0
  for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
export function validateSource(value, ownHost) {
  if (
    typeof value !== "string" ||
    value.length > 8192 ||
    /[\u0000-\u0020\\]/u.test(value)
  )
    throw Error("URL")
  const u = new URL(value)
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.hash ||
    (u.port && u.port !== "443")
  )
    throw Error("URL")
  const h = u.hostname.toLowerCase()
  if (
    h === ownHost ||
    h === "fakeyou.eu.org" ||
    h.endsWith(".fakeyou.eu.org") ||
    h === "localhost" ||
    h.endsWith(".") ||
    h.includes(":") ||
    h.startsWith("[") ||
    /^\d+(?:\.\d+)*$/.test(h) ||
    !h.includes(".") ||
    /\.(?:local|internal|localhost|test|invalid)$/.test(h)
  )
    throw Error("URL")
  return u
}
async function limitedText(response, max = LIMIT) {
  if (Number(response.headers.get("content-length")) > max) throw Error("SIZE")
  const reader = response.body?.getReader()
  if (!reader) return ""
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > max) {
      await reader.cancel()
      throw Error("SIZE")
    }
    chunks.push(value)
  }
  const data = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    data.set(c, at)
    at += c.length
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(data)
}
function isRemoteSource(source) {
  return /^https?:\/\/\S+$/i.test(source.trim())
}
async function readRemoteSource(source, ownHost) {
  await validateResolvedSource(source, { ownHost })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const response = await fetch(source.href, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "User-Agent": "Surge/6.0 YanyuSub/1.0",
        Accept: "text/plain, application/yaml, application/json, */*",
      },
    })
    if (!response.ok)
      return {
        message:
          response.status >= 300 && response.status < 400
            ? "订阅链接发生跳转，请填写最终的 HTTPS 地址"
            : "订阅源暂时未返回可用内容",
      }
    const text = await limitedText(response)
    if (!text.trim()) return { message: "订阅源暂时未返回可用内容" }
    if (/^\s*<(?:!doctype|html)/i.test(text))
      return { message: "来源返回了网页，请检查是否填写订阅链接" }
    return { text }
  } finally {
    clearTimeout(timer)
  }
}
async function convertPluginSources(sources, target, host) {
  const bodies = await Promise.all(
    sources.map(async (value) => {
      if (!isRemoteSource(value)) return value
      const result = await readRemoteSource(
        validateSource(value.trim(), host),
        host,
      )
      if (typeof result.text !== "string") throw Error("SOURCE")
      return result.text
    }),
  )
  return convertTexts({ target, sources: bodies }).content
}
const prefix = "subscription:v1:"
const sourceCode =
  '<https://github.com/BABYANYU/yanyu-yaml-store/tree/main/src/subscription>; rel="source"'
const outputHeaders = {
  ...secure,
  Link: sourceCode,
  "Cache-Control": "private, no-store",
  "Content-Type": "text/plain; charset=utf-8",
  "X-Robots-Tag": "noindex, nofollow",
}

async function publish(request, env, url) {
  if (request.method !== "POST") return json({ message: "请使用 POST" }, 405)
  const token = request.headers
    .get("Authorization")
    ?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
  if (
    !token ||
    !equalHex(
      await sha256Hex(token),
      env.PLUGIN_TOKEN_HASH ?? PLUGIN_TOKEN_HASH,
    )
  )
    return json({ message: "插件令牌无效" }, 401)
  if (!publishLimited(request.headers.get("CF-Connecting-IP") || "unknown"))
    return json({ message: "请求过于频繁" }, 429)
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return json({ message: "请提交 JSON" }, 415)
  let data
  try {
    data = JSON.parse(await limitedText(request, PUBLISH_MAX))
  } catch (error) {
    return json(
      { message: "请求过大或格式错误" },
      error.message === "SIZE" ? 413 : 400,
    )
  }
  if (!TARGETS.has(data?.target)) return json({ message: "输出格式无效" }, 422)
  const { sources, target } = data
  let content = data.content
  let dynamic = false
  if (sources !== undefined) {
    if (
      content !== undefined ||
      !Array.isArray(sources) ||
      !sources.length ||
      sources.length > 4 ||
      sources.some((s) => typeof s !== "string" || !s.trim())
    )
      return json({ message: "来源无效" }, 422)
    dynamic = sources.some(isRemoteSource)
    try {
      content = await convertPluginSources(sources, target, url.hostname)
    } catch {
      return json({ message: "来源不可读取或格式不兼容" }, 422)
    }
  }
  if (typeof content !== "string" || !content.trim())
    return json({ message: "配置内容为空" }, 422)
  if (new TextEncoder().encode(content).length > PUBLISH_MAX)
    return json({ message: "配置过大" }, 413)
  const key = randomToken()
  const record = dynamic ? { sources, target } : { content, target }
  await env.PB.put(prefix + key, JSON.stringify(record))
  return json({ url: url.origin + "/s/" + key, expiresAt: null }, 200, {
    Link: sourceCode,
  })
}

export async function subscriptionRoute(request, env) {
  const url = new URL(request.url)
  const match = url.pathname.match(/^\/s\/([a-zA-Z0-9]{22})$/)
  if (url.pathname !== "/api/plugin/publish" && !match) return null
  try {
    if (!match) return await publish(request, env, url)
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405 })
    const key = match[1]
    const record = await env.PB.get(prefix + key, "json")
    if (!record) return null
    if (request.method === "HEAD")
      return new Response(null, { headers: outputHeaders })
    let content = record.content
    if (record.sources) {
      if (!limited(key)) return json({ message: "请求过于频繁" }, 429)
      try {
        content = await convertPluginSources(
          record.sources,
          record.target,
          url.hostname,
        )
      } catch {
        return json({ message: "上游订阅暂时不可用" }, 502)
      }
    }
    return new Response(content, { headers: outputHeaders })
  } catch {
    return json({ message: "订阅服务暂时不可用" }, 503)
  }
}
