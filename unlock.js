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

  // ── gzip 解压：现代浏览器用原生 DecompressionStream；老 Safari (<16.4) 走纯 JS inflate ──
  var LEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
  ]
  var LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
  var DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
  ]
  var DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]
  var CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

  function jsInflateRaw(src, start) {
    var pos = start
    var bitbuf = 0
    var bitcnt = 0
    var out = new Uint8Array(1 << 16)
    var outLen = 0

    function ensure(n) {
      if (outLen + n <= out.length) return
      var nb = new Uint8Array(Math.max(out.length * 2, outLen + n))
      nb.set(out.subarray(0, outLen))
      out = nb
    }
    function bits(n) {
      while (bitcnt < n) {
        if (pos >= src.length) throw new Error("inflate eof")
        bitbuf |= src[pos++] << bitcnt
        bitcnt += 8
      }
      var v = bitbuf & ((1 << n) - 1)
      bitbuf >>>= n
      bitcnt -= n
      return v
    }
    function buildTree(lens, num) {
      var MAX = 15
      var count = new Int32Array(MAX + 1)
      for (var i = 0; i < num; i++) count[lens[i]]++
      count[0] = 0
      var offs = new Int32Array(MAX + 1)
      var total = 0
      for (var l = 1; l <= MAX; l++) {
        offs[l] = total
        total += count[l]
      }
      var symbols = new Int32Array(total)
      for (var j = 0; j < num; j++) {
        var len = lens[j]
        if (len) symbols[offs[len]++] = j
      }
      return { count: count, symbols: symbols, max: MAX }
    }
    function decode(tree) {
      var code = 0
      var first = 0
      var index = 0
      for (var len = 1; len <= tree.max; len++) {
        code |= bits(1)
        var count = tree.count[len]
        if (code - first < count) return tree.symbols[index + (code - first)]
        index += count
        first = (first + count) << 1
        code <<= 1
      }
      throw new Error("inflate bad code")
    }
    var fixedLit = null
    var fixedDist = null
    function getFixed() {
      if (!fixedLit) {
        var lit = new Uint8Array(288)
        for (var i = 0; i < 144; i++) lit[i] = 8
        for (var i2 = 144; i2 < 256; i2++) lit[i2] = 9
        for (var i3 = 256; i3 < 280; i3++) lit[i3] = 7
        for (var i4 = 280; i4 < 288; i4++) lit[i4] = 8
        fixedLit = buildTree(lit, 288)
        var dist = new Uint8Array(30)
        for (var d = 0; d < 30; d++) dist[d] = 5
        fixedDist = buildTree(dist, 30)
      }
    }

    var last = 0
    do {
      last = bits(1)
      var type = bits(2)
      if (type === 0) {
        bitbuf = 0
        bitcnt = 0
        var len = src[pos] | (src[pos + 1] << 8)
        pos += 4
        ensure(len)
        out.set(src.subarray(pos, pos + len), outLen)
        outLen += len
        pos += len
        continue
      }
      var litTree
      var distTree
      if (type === 1) {
        getFixed()
        litTree = fixedLit
        distTree = fixedDist
      } else if (type === 2) {
        var hlit = bits(5) + 257
        var hdist = bits(5) + 1
        var hclen = bits(4) + 4
        var clLens = new Uint8Array(19)
        for (var c = 0; c < hclen; c++) clLens[CL_ORDER[c]] = bits(3)
        var clTree = buildTree(clLens, 19)
        var total = hlit + hdist
        var lens = new Uint8Array(total)
        var idx = 0
        while (idx < total) {
          var sym = decode(clTree)
          if (sym < 16) {
            lens[idx++] = sym
          } else if (sym === 16) {
            var rep = bits(2) + 3
            var prev = lens[idx - 1]
            while (rep-- > 0) lens[idx++] = prev
          } else if (sym === 17) {
            var rep2 = bits(3) + 3
            while (rep2-- > 0) lens[idx++] = 0
          } else {
            var rep3 = bits(7) + 11
            while (rep3-- > 0) lens[idx++] = 0
          }
        }
        litTree = buildTree(lens, hlit)
        distTree = buildTree(lens.subarray(hlit), hdist)
      } else {
        throw new Error("inflate bad block")
      }
      for (;;) {
        var s = decode(litTree)
        if (s < 256) {
          ensure(1)
          out[outLen++] = s
        } else if (s === 256) {
          break
        } else {
          var li = s - 257
          var copyLen = LEN_BASE[li] + bits(LEN_EXT[li])
          var ds = decode(distTree)
          var dist = DIST_BASE[ds] + bits(DIST_EXT[ds])
          ensure(copyLen)
          for (var k = 0; k < copyLen; k++) {
            out[outLen] = out[outLen - dist]
            outLen++
          }
        }
      }
    } while (!last)
    return out.subarray(0, outLen)
  }

  function jsGunzip(u8) {
    if (!(u8[0] === 0x1f && u8[1] === 0x8b && u8[2] === 8)) throw new Error("not gzip")
    var flg = u8[3]
    var p = 10
    if (flg & 4) {
      var xlen = u8[p] | (u8[p + 1] << 8)
      p += 2 + xlen
    }
    if (flg & 8) {
      while (u8[p] !== 0) p++
      p++
    }
    if (flg & 16) {
      while (u8[p] !== 0) p++
      p++
    }
    if (flg & 2) p += 2
    return jsInflateRaw(u8, p)
  }

  async function gunzipBytes(pt) {
    if (typeof DecompressionStream !== "undefined") {
      var ds = new DecompressionStream("gzip")
      var decompressed = await new Response(new Blob([pt]).stream().pipeThrough(ds)).arrayBuffer()
      return new Uint8Array(decompressed)
    }
    return jsGunzip(new Uint8Array(pt))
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
    if (flags & 1) return await gunzipBytes(pt)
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
    jsGunzip: jsGunzip,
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
    if (!supportsServiceWorker()) throw new Error("当前浏览器不支持 Service Worker")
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

  function supportsServiceWorker() {
    return (
      typeof navigator !== "undefined" &&
      !!navigator.serviceWorker &&
      typeof navigator.serviceWorker.register === "function" &&
      !!window.isSecureContext
    )
  }

  // 微信/QQ 等内置浏览器、老 WebView 不支持 Service Worker → 整个站没法本地解密。
  // 不要留用户在密码页上打转，直接给「用系统浏览器打开」的指引。
  function showCompat(reason) {
    var form = document.getElementById("lock-ui")
    var compat = document.getElementById("compat")
    if (form) form.style.display = "none"
    if (!compat) {
      compat = document.createElement("div")
      compat.id = "compat"
      compat.className = "card"
      compat.innerHTML =
        '<h1>沧海巨浪</h1><p class="sub">请用系统浏览器打开</p>' +
        '<p class="msg" id="compat-why"></p>' +
        '<p class="hint">微信 / QQ 等内置浏览器不支持本地解密。点右上角 ⋯ → 在浏览器中打开（Safari / Chrome），或复制链接到浏览器。</p>' +
        '<p class="hint" id="compat-url" style="color:#a9a9b2;word-break:break-all"></p>' +
        '<button type="button" id="compat-copy">复制链接</button>'
      document.body.appendChild(compat)
    }
    compat.hidden = false
    var why = document.getElementById("compat-why")
    if (why) why.textContent = reason ? "原因：" + reason : ""
    var url = baseUrl.href
    var urlEl = document.getElementById("compat-url")
    if (urlEl) urlEl.textContent = url
    var copyBtn = document.getElementById("compat-copy")
    if (copyBtn) {
      copyBtn.onclick = function () {
        var done = function () {
          copyBtn.textContent = "已复制"
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(done, function () {})
        } else {
          var ta = document.createElement("textarea")
          ta.value = url
          document.body.appendChild(ta)
          ta.select()
          try {
            document.execCommand("copy")
            done()
          } catch (e) {}
          document.body.removeChild(ta)
        }
      }
    }
  }

  async function boot() {
    var form = document.getElementById("lock-ui")
    if (!form) return
    if (!supportsServiceWorker()) {
      return showCompat("当前浏览器不支持 Service Worker")
    }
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
        var emsg = e && e.message ? e.message : "unknown"
        if (/worker/i.test(emsg)) return showCompat(emsg)
        setMsg("解锁失败：" + emsg, false)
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
