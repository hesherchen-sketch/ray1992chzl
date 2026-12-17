/*
 * sw.js — Service Worker：同域请求全部拦截，用会话密钥解密 __sealed/<hmac>.enc 后返回。
 *
 * 密钥只存在于 sessionStorage（标签页级）+ 本 SW 的内存里，不落盘、不进 IndexedDB。
 * SW 被浏览器回收后：导航请求拿到解锁页 → 解锁页从 sessionStorage 无声取回密钥 → 重放原地址；
 * 子资源请求则由 SW 向仍然开着的页面要密钥（chzl-need-key → chzl-key）。
 */
importScripts("./unlock.js")

const SCOPE = self.registration.scope // https://host/ray1992chzl/
const SCOPE_PATH = new URL(SCOPE).pathname
const META_URL = new URL("sealed-meta.json", SCOPE).href
const BLOB_DIR = new URL("__sealed/", SCOPE).href

const PASSTHROUGH = new Set(["sw.js", "unlock.js", "sealed-meta.json", "sealed-manifest.json", ".nojekyll"])

let BUNDLE = null // { raw, aes, hmac }
let META = null

self.addEventListener("install", () => {
  self.skipWaiting()
})

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener("message", (event) => {
  const d = event.data || {}
  if (d.type === "chzl-unlock" && typeof d.key === "string") {
    event.waitUntil(
      (async () => {
        let ok = false
        try {
          ok = await setKey(d.key)
        } catch (e) {
          ok = false
        }
        const port = event.ports && event.ports[0]
        if (port) port.postMessage({ ok })
      })(),
    )
  } else if (d.type === "chzl-lock") {
    BUNDLE = null
    const port = event.ports && event.ports[0]
    if (port) port.postMessage({ ok: true })
  }
})

async function loadMeta() {
  if (META) return META
  const resp = await fetch(META_URL, { cache: "no-store" })
  if (!resp.ok) throw new Error("meta " + resp.status)
  META = await resp.json()
  return META
}

async function setKey(rawB64) {
  const meta = await loadMeta()
  const bundle = await CHZL.importKeyBundle(rawB64)
  if (!(await CHZL.verifyBundle(bundle, meta))) return false
  BUNDLE = bundle
  return true
}

function askClient(client, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (!done) {
        done = true
        resolve(null)
      }
    }, timeoutMs)
    const ch = new MessageChannel()
    ch.port1.onmessage = (ev) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const k = ev.data && ev.data.key
      resolve(typeof k === "string" && k ? k : null)
    }
    try {
      client.postMessage({ type: "chzl-need-key" }, [ch.port2])
    } catch (e) {
      clearTimeout(timer)
      done = true
      resolve(null)
    }
  })
}

async function obtainKey(event) {
  // 只问发起这次请求的那个标签页（每个标签页自己决定 sessionStorage 里有没有密钥）
  if (!event.clientId) return null
  try {
    const c = await self.clients.get(event.clientId)
    if (!c) return null
    const k = await askClient(c, 1500)
    if (!k) return null
    if (await setKey(k)) return BUNDLE
  } catch (e) {}
  return null
}

function candidates(rel) {
  const out = []
  if (rel === "" || rel === "/") {
    out.push("index.html")
  } else if (rel.endsWith("/")) {
    out.push(rel + "index.html")
  } else {
    out.push(rel)
    if (!/\.[A-Za-z0-9]+$/.test(rel)) {
      out.push(rel + ".html")
      out.push(rel + "/index.html")
    }
  }
  // 首页根路径的原 index.html 密文在 __sealed 里，键是 "index.html"
  if (out.length === 0) out.push("index.html")
  return out
}

// 每个标签页独立解锁：SW 内存里的密钥可能来自别的标签页；解密出的 HTML 最前面插一段守卫，
// 本标签页 sessionStorage 里没有密钥就立刻隐藏页面、清掉 SW 内存密钥、原地重载 → 由 SW 发解锁页。
function withTabGuard(html) {
  if (html.includes("chzl-tab-guard")) return html
  const guard =
    '<script id="chzl-tab-guard">(function(){try{if(sessionStorage.getItem("__chzl_key"))return;' +
    'document.documentElement.style.visibility="hidden";' +
    "var c=navigator.serviceWorker&&navigator.serviceWorker.controller;" +
    'if(!c){location.replace("' +
    SCOPE_PATH +
    '");return}' +
    "var done=false;function go(){if(done)return;done=true;location.replace(location.href)}" +
    "var ch=new MessageChannel();ch.port1.onmessage=go;" +
    'c.postMessage({type:"chzl-lock"},[ch.port2]);setTimeout(go,300)}catch(e){}})();</script>'
  const m = /<head[^>]*>/i.exec(html)
  if (!m) return guard + html
  const at = m.index + m[0].length
  return html.slice(0, at) + guard + html.slice(at)
}

async function resolveAndDecrypt(rel) {
  for (const cand of candidates(rel)) {
    let id
    try {
      id = await CHZL.hmacBlobId(BUNDLE, cand)
    } catch (e) {
      continue
    }
    let resp
    try {
      resp = await fetch(BLOB_DIR + id + ".enc", { cache: "default" })
    } catch (e) {
      continue
    }
    if (!resp.ok) continue
    let plain
    try {
      plain = await CHZL.decryptSealedBlob(BUNDLE, cand, await resp.arrayBuffer())
    } catch (e) {
      continue
    }
    let body = plain
    if (cand.toLowerCase().endsWith(".html")) {
      const dec = new TextDecoder().decode(plain)
      body = new TextEncoder().encode(withTabGuard(dec))
    }
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": CHZL.mimeFor(cand),
        "cache-control": "no-store",
      },
    })
  }
  return null
}

async function serveLockPage() {
  try {
    const resp = await fetch(SCOPE, { cache: "no-store" })
    const body = await resp.text()
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    })
  } catch (e) {
    return new Response("locked", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  }
}

async function handleRequest(event, rel) {
  if (!BUNDLE) BUNDLE = await obtainKey(event)
  if (!BUNDLE) {
    if (event.request.mode === "navigate") return serveLockPage()
    return new Response("locked", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  }
  const hit = await resolveAndDecrypt(rel)
  if (hit) return hit
  if (event.request.mode === "navigate") return serveLockPage()
  return new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}

self.addEventListener("fetch", (event) => {
  const req = event.request
  if (req.method !== "GET") return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (!url.pathname.startsWith(SCOPE_PATH)) return
  let rel
  try {
    rel = decodeURIComponent(url.pathname.slice(SCOPE_PATH.length))
  } catch (e) {
    return
  }
  if (PASSTHROUGH.has(rel)) return
  if (rel.startsWith("__sealed/")) return
  event.respondWith(handleRequest(event, rel))
})
