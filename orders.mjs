import { createHash } from "node:crypto";
import { forwardLead } from "./crm-forward.mjs";

const money = amount => amount.toLocaleString("uk-UA") + " грн";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function settings(env) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = env.TELEGRAM_CHAT_ID?.trim();
  const topic = env.TELEGRAM_MESSAGE_THREAD_ID?.trim();
  if (!/^\d+:[\w-]+$/.test(token || "") || !/^-?[1-9]\d*$/.test(chat || "")) return null;
  if (topic && (!/^[1-9]\d*$/.test(topic) || !Number.isSafeInteger(Number(topic)))) return null;
  try {
    const url = new URL(env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/"
        || url.search || url.hash || /(^|\.)localhost$|^127\.|^\[::1\]$/.test(url.hostname)) return null;
    return { origin: url.origin, token, chat, topic };
  } catch {
    return null;
  }
}

function campaignTags(input) {
  const result = {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return result;
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    if (typeof input[key] !== "string") continue;
    const value = input[key].normalize("NFKC").trim();
    // Exclude links, addresses, phone-like sequences and control characters before truncating.
    if (!/^[\p{L}\p{N} _-]+$/u.test(value)) continue;
    if (!/^\d{15,22}$/.test(value) && /(?:\p{Nd}[ _-]*){9}/u.test(value)) continue;
    result[key] = Array.from(value).slice(0, 100).join("").trim();
  }
  return result;
}

// One server serves one product. Prices and product details always come from product.json.
function orderLines(item, data) {
  const name = typeof data?.name === "string" ? data.name.trim() : "";
  const { phone, quantity, variant, extra } = data || {};
  if (name.length < 2 || name.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
      || typeof phone !== "string" || !/^\+380[1-9]\d{8}$/.test(phone)
      || !Number.isInteger(quantity) || quantity < 1 || quantity > 99 || data.website) return null;
  if (item.variants.length ? !item.variants.includes(variant) : variant !== undefined) return null;
  if (extra !== undefined && (!item.extra || extra !== item.extra[0])) return null;

  const lines = ["Нова заявка · " + item.shop_name, "", "Ім’я — " + name,
    "Телефон — " + phone, "", "Товар — " + item.name];
  if (variant) lines.push("Варіант — " + variant);
  lines.push("Кількість — " + quantity + " шт.");
  if (item.price != null) {
    const rate = quantity >= 3 && item.percent3 ? item.percent3 : quantity >= 2 ? item.percent2 : 0;
    const gross = quantity * item.price;
    const subtotal = item.pair_off
      ? gross - Math.floor(quantity / 2) * item.pair_off
      : Math.round(gross * (100 - rate) / 100);
    lines.push("Ціна за одиницю — " + money(item.price));
    if (gross > subtotal) lines.push("Знижка — " + money(gross - subtotal));
    if (extra) lines.push("Додати " + extra + " · " + money(item.extra[1]));
    lines.push("Разом — " + money(subtotal + (extra ? item.extra[1] : 0)));
  } else {
    lines.push("Уточнити ціну");
  }
  for (const [key, value] of Object.entries(campaignTags(data.utm))) lines.push(key + " — " + value);
  return lines;
}

async function deliver(config, text, send) {
  try {
    const response = await send("https://api.telegram.org/bot" + config.token + "/sendMessage", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(9000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: config.chat, text, link_preview_options: { is_disabled: true },
        ...(config.topic ? { message_thread_id: Number(config.topic) } : {})
      })
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result?.ok === true && Number.isInteger(result.result?.message_id);
  } catch {
    // The request URL contains the bot token. Never log transport errors or order data.
    return false;
  }
}

function crmOrder(item,data,key) {
  const quantity=data.quantity, rate=quantity>=3 && item.percent3 ? item.percent3 : quantity>=2 ? item.percent2 : 0;
  const gross=quantity*(item.price||0);
  const subtotal=item.pair_off ? gross-Math.floor(quantity/2)*item.pair_off : Math.round(gross*(100-rate)/100);
  const source="landing-"+createHash("sha256").update(item.shop_name+"\n"+item.name).digest("hex").slice(0,12);
  const utm=Object.fromEntries(Object.entries(campaignTags(data.utm)).map(([k,v])=>[k.slice(4),v]));
  return {request_id:key,source,landing:item.name.slice(0,120),product:item.name,name:data.name.trim(),phone:data.phone,
    quantity,total:item.price==null?null:subtotal+(data.extra?item.extra[1]:0),
    details:[data.variant,data.extra].filter(Boolean).join(" · "),utm};
}
export function orderHandler(item, config, send, env=process.env) {
  // Pending and confirmed requests share a promise. Keep only hashes and statuses in memory.
  const recent = new Map();
  return async (key, data) => {
    if (!config) return 503;
    if (typeof key !== "string" || !uuid.test(key)) return 400;
    const lines = orderLines(item, data);
    if (!lines) return 400;
    const digest = createHash("sha256").update(JSON.stringify(lines)).digest("hex");
    const now = Date.now();
    for (const [id, entry] of recent) if (entry.expires <= now) recent.delete(id);
    const previous = recent.get(key);
    if (previous) return previous.digest === digest ? previous.result : 409;
    if (recent.size >= 5000) return 429;
    lines.push("", new Date(now).toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" }) + " · Київ",
      "Заявка № " + key.slice(0, 8));
    const result = (async () => {
      const crm = await forwardLead(env,crmOrder(item,data,key),send);
      if (crm?.warning) lines.push("⚠ Зв’язок із CRM не підтверджено. Звірте заявку вручну.");
      return deliver(config,lines.join("\n"),send);
    })().catch(() => false).then(sent => {
      if (!sent) recent.delete(key);
      return sent ? 200 : 502;
    });
    recent.set(key, { digest, result, expires: now + 30 * 60_000 });
    return result;
  };
}
