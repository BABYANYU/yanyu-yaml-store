import { test, expect, vi } from "vitest"
import { env, ctx } from "cloudflare:test"
import worker from "../src/index.js"
import { createHash } from "node:crypto"
const token = "a".repeat(64)
const runtime = {
  ...env,
  PB: env.PB,
  PLUGIN_TOKEN_HASH: createHash("sha256").update(token).digest("hex"),
}
const url = "https://fakeyou.eu.org/api/plugin/publish"
const call = (path, options) =>
  worker.fetch(new Request(path, options), runtime, ctx)
const publish = (data, auth = token) =>
  call(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: "Bearer " + auth,
    },
    body: JSON.stringify(data),
  })
test("reject missing credentials and disallowed subscription sources", async () => {
  expect((await publish({}, "")).status).toBe(401)
  expect(
    (await publish({ target: "Surge", sources: ["https://127.0.0.1/sub"] }))
      .status,
  ).toBe(422)
})
for (const target of ["Mihomo", "Surge"])
  test(
    "plugin " + target + " persistent links and storage isolation",
    async () => {
      const response = await publish({
        target,
        sources: ["trojan://fake@node.example.com:443#Fixture"],
      })
      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.expiresAt).toBeNull()
      const key = new URL(result.url).pathname.split("/").pop()
      expect(key).toMatch(/^[A-Za-z0-9]{22}$/)
      expect(await env.PB.get(key)).toBeNull()
      const read = await call(result.url)
      expect(read.status).toBe(200)
      expect(await read.text()).toContain(
        target === "Surge" ? "[Proxy]" : "proxies:",
      )
      const alternate = await call(
        "https://fakeyou.eu.org/subscription:v1:" + key,
      )
      expect(await alternate.text()).not.toContain("node.example.com")
    },
  )
test("preconverted YAML is served unchanged", async () => {
  const content = "proxies: []"
  const result = await (await publish({ target: "Mihomo", content })).json()
  expect(await (await call(result.url)).text()).toBe(content)
})

test("dynamic subscription refreshes on each GET without disclosing source", async () => {
  let index = 0
  vi.stubGlobal("fetch", async (address) => {
    const u = new URL(address)
    if (u.hostname === "cloudflare-dns.com")
      return Response.json({
        Status: 0,
        Answer:
          u.searchParams.get("type") === "A"
            ? [{ name: "subscriptions.mock-provider.net.", type: 1, data: "8.8.8.8" }]
            : [],
      })
    expect(u.hostname).toBe("subscriptions.mock-provider.net")
    return new Response("trojan://fake@node.example.com:443#Demo" + ++index)
  })
  try {
    const reply = await publish({
      target: "Surge",
      sources: ["https://subscriptions.mock-provider.net/link"],
    })
    expect(reply.status).toBe(200)
    const result = await reply.json()
    for (const n of [2, 3]) {
      const body = await (await call(result.url)).text()
      expect(body).toContain("Demo" + n)
      expect(body).not.toContain("subscriptions.mock-provider.net")
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
