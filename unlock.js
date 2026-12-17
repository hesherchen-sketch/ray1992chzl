/*
 * unlock.js — 沧海巨浪加密站：浏览器侧解密核心 + 解锁页逻辑。
 *
 * 同一份文件被两处使用：
 *   1) 解锁页（lock.html → index.html / 404.html）用 script 标签加载
 *   2) Service Worker（sw.js）用 importScripts 加载（此时 document 不存在，只暴露 CHZL 工具）
 *
 * 算法：PBKDF2-HMAC-SHA256(600000) → 32B 密钥；AES-256-GCM；密文格式见 seal.mjs
 */
;(function () {
  "use strict"

  var KEY_STORE = "__chzl_key"
  var VERIFIER_PLAINTEXT = "chzl-site-verifier-v1"
  var AAD_VERIFIER = "chzl-verifier:v1"
  var MAGIC = "CHZLSEAL"

  var te = new TextEncoder()
  var td = new TextDecoder()

  function b64ToBytes(b64) {
    var bin = atob(b64)
    var out = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  function bytesToB64(bytes) {
    var s = ""
    var chunk = 0x8000
    for (var i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
    }
    return btoa(s)
  }
  function bytesToHex(buf) {
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
    var out = ""
    for (var i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, "0")
    return out
  }
  function concat(a, b) {
    var out = new Uint8Array(a.length + b.length)
    out.set(a, 0)
    out.set(b, a.length)
    return out
  }

  async function deriveRawKey(password, saltB64, iterations) {
    var baseKey = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, [
      "deriveBits",
    ])
    var bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: b64ToBytes(saltB64), iterations: iterations, hash: "SHA-256" },
      baseKey,
      256,
    )
    return bytesToB64(new Uint8Array(bits))
  }

  async function importKeyBundle(rawB64) {
    var raw = b64ToBytes(rawB64)
    if (raw.length !== 32) throw new Error("bad key length")
    var aes = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"])
    var hmac = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ])
    return { raw: rawB64, rawBytes: raw, aes: aes, hmac: hmac }
  }

  async function hmacBlobId(bundle, rel) {
    var sig = await crypto.subtle.sign("HMAC", bundle.hmac, te.encode("path:" + rel))
    return bytesToHex(sig).slice(0, 40)
  }

  async function verifyBundle(bundle, meta) {
    try {
      var v = meta.verifier
      var pt = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: b64ToBytes(v.iv),
          additionalData: te.encode(AAD_VERIFIER),
          tagLength: 128,
        },
        bundle.aes,
        concat(b64ToBytes(v.ct), b64ToBytes(v.tag)),
      )
      return td.decode(pt) === VERIFIER_PLAINTEXT
    } catch (e) {
      return false
    }
  }

  async function decryptSealedBlob(bundle, rel, buf) {
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
    if (u8.length < 8 + 2 + 12 + 16) throw new Error("blob too short")
    for (var i = 0; i < 8; i++) {
      if (u8[i] !== MAGIC.charCodeAt(i)) throw new Error("bad magic")
    }
    var flags = u8[9]
    var iv = u8.subarray(10, 22)
    var body = u8.subarray(22)
    var pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv,
        additionalData: te.encode("chzl-file:" + rel + ":v1"),
        tagLength: 128,
      },
      bundle.aes,
      body,
    )
    if (flags & 1) {
      var ds = new DecompressionStream("gzip")
      var decompressed = await new Response(new Blob([pt]).stream().pipeThrough(ds)).arrayBuffer()
      return new Uint8Array(decompressed)
    }
    return new Uint8Array(pt)
  }

  var MIME = {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    md: "text/plain; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    pdf: "application/pdf",
    zip: "application/zip",
  }
  function mimeFor(rel) {
    var m = /\.([A-Za-z0-9]+)$/.exec(rel)
    return (m && MIME[m[1].toLowerCase()]) || "application/octet-stream"
  }

  var CHZL = (globalThis.CHZL = {
    KEY_STORE: KEY_STORE,
    VERIFIER_PLAINTEXT: VERIFIER_PLAINTEXT,
    b64ToBytes: b64ToBytes,
    bytesToB64: bytesToB64,
    bytesToHex: bytesToHex,
    deriveRawKey: deriveRawKey,
    importKeyBundle: importKeyBundle,
    hmacBlobId: hmacBlobId,
    verifyBundle: verifyBundle,
    decryptSealedBlob: decryptSealedBlob,
    mimeFor: mimeFor,
  })

  // ── 以下只在解锁页里跑（Service Worker 上下文里 document 不存在）────────────
  if (typeof document === "undefined") return

  var baseUrl = new URL("./", document.baseURI) // e.g. https://host/ray1992chzl/
  var basePath = baseUrl.pathname // /ray1992chzl/
  var metaCache = null

  async function loadMeta() {
    if (metaCache) return metaCache
    var resp = await fetch(new URL("sealed-meta.json", baseUrl).href, { cache: "no-store" })
    if (!resp.ok) throw new Error("meta " + resp.status)
    metaCache = await resp.json()
    return metaCache
  }

  function targetUrl() {
    var p = location.pathname
    if (!p.startsWith(basePath)) return baseUrl.href
    var rel = p.slice(basePath.length)
    if (rel === "" || rel === "index.html" || rel === "404.html" || rel === "lock.html") {
      return baseUrl.href
    }
    return p + location.search + location.hash
  }

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms)
    })
  }

  async function ensureController() {
    if (!("serviceWorker" in navigator)) throw new Error("当前浏览器不支持 Service Worker")
    var reg = await navigator.serviceWorker.register(new URL("sw.js", baseUrl).href, {
      scope: basePath,
    })
    await navigator.serviceWorker.ready
    var deadline = Date.now() + 5000
    while (!navigator.serviceWorker.controller && Date.now() < deadline) {
      await sleep(100)
    }
    return Boolean(navigator.serviceWorker.controller)
  }

  function sendKey(keyB64) {
    return new Promise(function (resolve) {
      var ctrl = navigator.serviceWorker.controller
      if (!ctrl) return resolve(false)
      var ch = new MessageChannel()
      var done = false
      var timer = setTimeout(function () {
        if (!done) {
          done = true
          resolve(false)
        }
      }, 4000)
      ch.port1.onmessage = function (ev) {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(Boolean(ev.data && ev.data.ok))
      }
      ctrl.postMessage({ type: "chzl-unlock", key: keyB64 }, [ch.port2])
    })
  }

  async function unlockWithRawKey(rawB64) {
    var meta = await loadMeta()
    var bundle = await importKeyBundle(rawB64)
    if (!(await verifyBundle(bundle, meta))) return false
    try {
      sessionStorage.setItem(KEY_STORE, rawB64)
    } catch (e) {}
    var controlled = await ensureController()
    if (!controlled) {
      // 第一次注册时本页还没被 SW 接管：刷新一次，新加载会走自动解锁路径
      var n = Number(sessionStorage.getItem("__chzl_reload") || "0")
      if (n >= 2) throw new Error("Service Worker 未能接管页面")
      sessionStorage.setItem("__chzl_reload", String(n + 1))
      location.replace(location.href)
      return "reloading"
    }
    var ok = await sendKey(rawB64)
    if (!ok) {
      // SW 刚刚被回收又醒来：直接再试一次
      await sleep(200)
      ok = await sendKey(rawB64)
    }
    if (!ok) throw new Error("无法把密钥交给 Service Worker")
    sessionStorage.removeItem("__chzl_reload")
    return true
  }

  async function unlockWithPassword(password) {
    var meta = await loadMeta()
    var raw = await deriveRawKey(password, meta.kdf.salt, meta.kdf.iterations)
    var ok = await unlockWithRawKey(raw)
    return ok
  }

  async function boot() {
    var form = document.getElementById("lock-ui")
    if (!form) return
    var input = document.getElementById("pw")
    var btn = document.getElementById("go")
    var msg = document.getElementById("msg")
    var target = targetUrl()

    function setMsg(text, info) {
      if (!msg) return
      msg.textContent = text || ""
      msg.className = "msg" + (info ? " info" : "")
    }
    function busy(on) {
      if (btn) btn.disabled = on
      if (input) input.disabled = on
    }
    function go() {
      location.replace(target)
    }

    var stored = null
    try {
      stored = sessionStorage.getItem(KEY_STORE)
    } catch (e) {}
    if (stored) {
      busy(true)
      setMsg("正在解锁…", true)
      try {
        var res = await unlockWithRawKey(stored)
        if (res === true) return go()
        if (res === "reloading") return
      } catch (e) {}
      try {
        sessionStorage.removeItem(KEY_STORE)
      } catch (e) {}
      busy(false)
      setMsg("会话已过期，请重新输入密码", false)
    }

    form.addEventListener("submit", async function (ev) {
      ev.preventDefault()
      var pw = input ? input.value : ""
      if (!pw) return setMsg("请输入密码")
      busy(true)
      setMsg("正在验证…", true)
      try {
        var res = await unlockWithPassword(pw)
        if (res === "reloading") return
        if (res === true) return go()
        busy(false)
        setMsg("密码错误", false)
        if (input) {
          input.select()
          input.focus()
        }
      } catch (e) {
        busy(false)
        setMsg("解锁失败：" + (e && e.message ? e.message : "unknown"), false)
      }
    })

    if (input) input.focus()
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot)
  } else {
    boot()
  }
})()
