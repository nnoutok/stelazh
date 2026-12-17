import { createSiteLink, describeSite, warmSite } from "./crm-forward.mjs";
import http from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { gzipSync, brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { orderHandler, settings } from "./orders.mjs";

const PAGE_PATH = fileURLToPath(new URL("./index.html", import.meta.url));
const POLICY_FILES = new Set(["politika.html", "ugoda.html"]);
const ICON_FILES = new Set(["favicon.svg", "favicon.ico"]);
const BODY_LIMIT = 4096;
const BODY_TIMEOUT_MS = 10000;
const RATE_WINDOW_MS = 60000;
const RATE_LIMIT = 120;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function bodyBuffer(request) {
  const length = request.headers["content-length"];
  if (length && (!/^\d+$/.test(length) || Number(length) > BODY_LIMIT)) {
    return Promise.reject(new HttpError(413, "Завеликий запит."));
  }
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    const cleanup = () => {
      clearTimeout(timer);
      request.off("data", onData); request.off("end", onEnd);
      request.off("aborted", onAborted); request.off("error", onError);
    };
    const fail = error => { cleanup(); request.pause(); reject(error); };
    const onData = chunk => {
      total += chunk.length;
      // Enforce the byte limit before storing a chunk or allocating a combined body.
      if (total > BODY_LIMIT) return fail(new HttpError(413, "Завеликий запит."));
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, total)); };
    const onAborted = () => fail(new HttpError(400, "Запит перервано."));
    const onError = () => fail(new HttpError(400, "Не вдалося прочитати запит."));
    const timer = setTimeout(() => fail(new HttpError(408, "Час очікування запиту минув.")), BODY_TIMEOUT_MS);
    timer.unref();
    request.on("data", onData); request.on("end", onEnd);
    request.on("aborted", onAborted); request.on("error", onError);
  });
}

function sendJson(response, status, data, { close = false } = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(close ? { Connection: "close" } : {}),
  });
  response.end(JSON.stringify(data));
}


// Serve only the generated HTML and content-hashed media. Config and source stay private.
function configuredProduct(product, env) {
  function amount(key, fallback) {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    if (key === "PRODUCT_OLD_PRICE" && raw === "0") return null;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 1e9)
      throw new Error(key + " must be a whole UAH amount from 1 to 1000000000");
    return Number(raw);
  }
  const price = amount("PRODUCT_PRICE", product.price);
  const old = amount("PRODUCT_OLD_PRICE", product.old_price);
  if (product.price == null && (price != null || old != null))
    throw new Error("Generate the page with a price before setting PRODUCT_PRICE");
  if (product.pair_off > price) throw new Error("PRODUCT_PRICE is below pair_off");
  return { ...product, price, old_price: old > price ? old : null };
}

function renderPrices(html, { price, old_price }) {
  if (price == null) return html;
  const money = value => value.toLocaleString("uk-UA") + "\u00a0₴";
  const unit = money(price);
  const previous = old_price ? "<del>" + money(old_price) + "</del>" : "";
  const saving = old_price ? "Вигода " + money(old_price - price) : "";
  return html
    .replace(/<span data-economy>[^<]*<\/span>/g, '<span data-economy>' + saving + '</span>')
    .replace(/<div class="price"><strong>[^<]*<\/strong>(?:<del>[^<]*<\/del>)?<\/div>/g,
      '<div class="price"><strong>' + unit + '</strong>' + previous + '</div>')
    .replace(/(<form id="order-form"[^>]*data-price=")\d+"/, (_, prefix) => prefix + price + '"')
    .replace(/(<strong id="total">|<aside id="dock" hidden><strong>)[^<]*/g,
      (_, prefix) => prefix + unit);
}

function createStaticResponder(env, active, product) {
  const assetsPath = path.join(path.dirname(PAGE_PATH), "media");
  let inventory;
  const cache = new Map();
  const types = { ".html": "text/html; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".webp": "image/webp",
    ".jpg": "image/jpeg", ".png": "image/png", ".avif": "image/avif",
    ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm" };
  let page = renderPrices(readFileSync(PAGE_PATH, "utf8"), product);
  const marker = 'data-order-endpoint=""';
  if (!page.includes(marker)) throw new Error("Expected the local order form in index.html");
  if (active) {
    page = page.replace(marker, 'data-order-endpoint="/api/orders" data-channel="telegram"');
    if (/^[1-9]\d*$/.test(env.META_PIXEL_ID || "")) {
      page = page.replace(/data-meta-pixel-id="\d*"/, 'data-meta-pixel-id="' + env.META_PIXEL_ID + '"');
    }
  }
  async function assetFiles() {
    inventory ||= readdir(assetsPath, { withFileTypes: true }).then(entries => new Set(
      entries.filter(entry => entry.isFile() && /^[a-f0-9]{16}\.(webp|jpg|png|avif|gif|mp4|webm)$/.test(entry.name)).map(entry => entry.name)
    )).catch(error => { inventory = undefined; if (error.code === 'ENOENT') return new Set(); throw error; });
    return inventory;
  }
  function load(file) {
    if (!cache.has(file)) cache.set(file, (file === PAGE_PATH ? Promise.resolve(Buffer.from(page)) : readFile(file)).then(bytes => {
      const representations = { identity: bytes };
      if (path.extname(file) === ".html") {
        representations.br = brotliCompressSync(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
        representations.gzip = gzipSync(bytes, { level: 6 });
      }
      return Object.fromEntries(Object.entries(representations).map(([encoding, body]) => [encoding, {
        body, etag: '"' + createHash('sha256').update(body).digest('hex') + '"'
      }]));
    }).catch(error => { cache.delete(file); throw error; }));
    return cache.get(file);
  }
  return async (request, response, route, method) => {
    let file;
    const isPage = route === '/' || route === '/index.html';
    if (isPage) file = PAGE_PATH;
    else if ((POLICY_FILES.has(route.slice(1)) || ICON_FILES.has(route.slice(1))) && route.startsWith('/')) {
      const candidate = path.join(path.dirname(PAGE_PATH), route.slice(1));
      if (existsSync(candidate)) file = candidate;
    }
    else if (route.startsWith('/media/')) {
      const name = route.slice('/media/'.length);
      if ((await assetFiles()).has(name)) file = path.join(assetsPath, name);
    }
    if (!file) return false;
    if (method !== 'GET' && method !== 'HEAD') {
      response.setHeader('Allow', 'GET, HEAD');
      sendJson(response, 405, { ok: false }, { close: true });
      return true;
    }
    const variants = await load(file);
    const accepted = new Map();
    for (const part of String(request.headers['accept-encoding'] || '').split(',')) {
      const [name, ...parameters] = part.trim().toLowerCase().split(';');
      const parameter = parameters.map(item => item.trim()).find(item => item.startsWith('q='));
      const quality = parameter === undefined ? 1 : Number(parameter.slice(2));
      if (name) accepted.set(name, Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0);
    }
    const quality = name => accepted.get(name) ?? (name === 'identity' ? (accepted.get('*') === 0 ? 0 : 1) : accepted.get('*') ?? 0);
    const encoding = ['br', 'gzip', 'identity'].filter(name => variants[name] && quality(name) > 0).sort((a, b) => quality(b) - quality(a))[0];
    if (!encoding) { sendJson(response, 406, { ok: false }); return true; }
    const { body, etag } = variants[encoding];
    const headers = {
      'Content-Type': types[path.extname(file)],
      'Cache-Control': path.extname(file) === '.html' || ICON_FILES.has(path.basename(file))
        ? 'no-cache' : 'public, max-age=31536000, immutable',
      'Vary': 'Accept-Encoding',
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...(encoding === 'identity' ? {} : { 'Content-Encoding': encoding }),
    };
    const validators = String(request.headers['if-none-match'] || '').split(',').map(value => value.trim().replace(/^W\//, ''));
    if (validators.includes('*') || validators.includes(etag)) {
      response.writeHead(304, headers);
      response.end();
    } else {
      response.writeHead(200, { ...headers, 'Content-Length': body.length });
      response.end(method === 'HEAD' ? undefined : body);
    }
    return true;
  };
}

export function createAppServer({ env = process.env, send = fetch,
    product = JSON.parse(readFileSync(new URL("./product.json", import.meta.url), "utf8")) } = {}) {
  const config = settings(env);
  product = configuredProduct(product, env);
  const serveStatic = createStaticResponder(env, Boolean(config), product);
  const siteLink = createSiteLink(env, config, product);
  const accept = orderHandler(product, config, send, { ...env, siteLink });
  let requestWindow = { started: 0, count: 0 };
  const server = http.createServer({ maxHeaderSize: 16384 }, async (request, response) => {
    const route = (request.url || "").split("?")[0];
    const method = request.method;
    const fail = status => sendJson(response, status, { ok: false }, { close: true });
    try {
      if (route === "/api/crm-link") {
        if (method !== "GET") return fail(405);
        const verify = new URL(request.url, "http://local").searchParams.get("check") === "1";
        return sendJson(response, 200, await describeSite(siteLink, verify, send));
      }
      if (route === "/healthz" || route === "/api/orders/status") {
        if (method !== "GET" && method !== "HEAD") return fail(405);
        return sendJson(response, 200, route === "/healthz" ? { ok: true } : { ready: Boolean(config) });
      }
      if (method === "GET" && (route === "/" || route === "/index.html")) warmSite(siteLink, send);
      if (await serveStatic(request, response, route, method)) return;
      if (route !== "/api/orders") return fail(404);
      if (method !== "POST") return fail(405);
      if (!config) return fail(503);
      if (request.headers.origin !== config.origin) return fail(403);
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) return fail(415);

      // Global per-process ceiling. Never trust proxy headers for visitor identity.
      const now = Date.now();
      if (now - requestWindow.started >= RATE_WINDOW_MS) requestWindow = { started: now, count: 0 };
      if (++requestWindow.count > RATE_LIMIT) {
        response.setHeader("Retry-After", "60");
        return fail(429);
      }
      const bytes = await bodyBuffer(request);
      let data;
      try { data = JSON.parse(bytes.toString("utf8")); } catch { return fail(400); }
      const key = request.headers["idempotency-key"];
      const status = await accept(key, data);
      sendJson(response, status, status === 200 ? { ok: true, id: key.slice(0, 8) } : { ok: false });
    } catch (error) {
      if (response.headersSent || response.destroyed) return response.destroy();
      fail(error instanceof HttpError ? error.status : 500);
    }
  });
  server.headersTimeout = 8000;
  server.requestTimeout = BODY_TIMEOUT_MS;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  // Idle clients cannot hold a socket indefinitely, including incomplete bodies.
  server.setTimeout(60000, socket => socket.destroy());
  return server;
}

const directlyInvoked = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (directlyInvoked) {
  const port = Number(process.env.PORT || 10000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be an integer from 1 to 65535.");
  const server = createAppServer();
  server.listen(port, "0.0.0.0", () => console.log(`Landing server listening on port ${port}`));
}
