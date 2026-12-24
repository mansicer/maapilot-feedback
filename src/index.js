// MaaPilot 反馈接收：POST /feedback 收一份反馈（清单 + zip 包），校验后存进 R2，再通知开发者。
// 上传协议由客户端定（MaaPilot 仓库 docs/cli.md「feedback」）：multipart/form-data，字段 manifest（JSON）和 bundle（zip）。
// 不保存提交者的 IP：IP 只在限流时用一下。

export const DEFAULTS = {
  MAX_BYTES: 5 * 1024 * 1024, // 包的上限，和客户端一致
  DAILY_MAX: 200, // 一天最多收多少份（防换着 IP 灌数据）
  MAX_UNPACKED: 50 * 1024 * 1024, // 包里声明的解压后总大小上限
  MAX_FILES: 12,
};

const SCHEMA = 1;
const ID_RE = /^fb-(\d{4})(\d{2})(\d{2})-\d{6}-[0-9a-f]{4}$/;
const CATEGORIES = new Set(["bug", "experience", "idea", "good", "other"]);
// 问题出在哪（可选；旧客户端不带）
const AREAS = new Set(["maapilot", "agent", "maa", "game", "unsure"]);
const ID_MAX_DAYS = 30; // 编号里的日期离今天最多差几天（客户端的草稿最多留 28 天）
// 客户端会产生的文件名，别的一律不收。截图收常见的位图格式；svg 能带脚本，不收
const FILE_RE = /^(feedback\.json|session\.md|session-raw\.txt|maa-log\.txt|shots\/[1-9]\.(png|jpe?g|webp))$/;
const MULTIPART_OVERHEAD = 64 * 1024;

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (e) {
      console.error("unhandled", e && e.message);
      return json(500, { ok: false, error: "internal" });
    }
  },
};

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/feedback" && request.method === "POST") return receive(request, env, ctx);
  if (path === "/feedback" && request.method === "GET") return adminList(request, env, url);
  const m = /^\/feedback\/(fb-[0-9a-f-]+)$/.exec(path);
  if (m && request.method === "GET") return adminGet(request, env, m[1]);
  if (path === "/" && request.method === "GET") {
    return new Response("MaaPilot feedback endpoint. See https://github.com/mansicer/MaaPilot\n", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return json(404, { ok: false, error: "not_found" });
}

function limits(env) {
  const num = (k) => (Number(env[k]) > 0 ? Number(env[k]) : DEFAULTS[k]);
  return { maxBytes: num("MAX_BYTES"), dailyMax: num("DAILY_MAX") };
}

// --- 接收 ------------------------------------------------------------------------------------

async function receive(request, env, ctx) {
  const { maxBytes, dailyMax } = limits(env);
  if (request.headers.get("x-maapilot-feedback") !== String(SCHEMA)) return json(400, { ok: false, error: "bad_client" });
  const ctype = request.headers.get("content-type") || "";
  if (!ctype.toLowerCase().startsWith("multipart/form-data")) return json(400, { ok: false, error: "bad_content_type" });
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes + MULTIPART_OVERHEAD) return json(413, { ok: false, error: "too_big" });

  if (env.LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return json(429, { ok: false, error: "rate_limited" });
  }

  const body = await readCapped(request, maxBytes + MULTIPART_OVERHEAD);
  if (body === null) return json(413, { ok: false, error: "too_big" });

  let form;
  try {
    form = await new Response(body, { headers: { "content-type": ctype } }).formData();
  } catch {
    return json(400, { ok: false, error: "bad_form" });
  }
  const manifestText = form.get("manifest");
  const file = form.get("bundle");
  if (typeof manifestText !== "string" || !file || typeof file === "string") return json(400, { ok: false, error: "bad_form" });

  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    return json(400, { ok: false, error: "bad_manifest" });
  }
  const bundle = new Uint8Array(await file.arrayBuffer());
  if (bundle.length > maxBytes) return json(413, { ok: false, error: "too_big" });

  const now = env.NOW ? new Date(env.NOW) : new Date(); // NOW：测试里固定时间
  const problem = await checkSubmission(manifest, bundle, now);
  if (problem) return json(400, { ok: false, error: problem });

  const prefix = keyPrefix(manifest.id);
  const manifestKey = `${prefix}manifest.json`;
  const claimKey = `${prefix}reservation.json`;
  const existing = await env.BUCKET.get(manifestKey);
  if (existing) return duplicate(env, ctx, existing, manifest);

  const claim = await env.BUCKET.get(claimKey);
  if (claim && (await claim.text()) !== manifest.sha256) return json(409, { ok: false, error: "id_taken" });

  const day = now.toISOString().slice(0, 10);
  const quota = await reserveDaily(env.BUCKET, day, manifest.id, dailyMax);
  if (quota === null) return json(429, { ok: false, error: "rate_limited" });
  if (!quota) return json(429, { ok: false, error: "daily_limit" });
  if (!claim) {
    const created = await env.BUCKET.put(claimKey, manifest.sha256, { onlyIf: { etagDoesNotMatch: "*" } });
    if (!created) {
      const winner = await env.BUCKET.get(claimKey);
      if (!winner || (await winner.text()) !== manifest.sha256) return json(409, { ok: false, error: "id_taken" });
    }
  }

  const stored = {
    schema: SCHEMA,
    id: manifest.id,
    created_at: str(manifest.created_at, 40),
    received_at: now.toISOString(),
    category: manifest.category,
    area: manifest.area ?? null,
    maapilot: str(manifest.maapilot, 40),
    digest: str(manifest.digest, 64),
    preview: str(manifest.preview, 200),
    bytes: bundle.length,
    sha256: manifest.sha256,
    files: manifest.files,
  };
  // 同一编号的不同内容由 reservation 拒绝，同样内容可安全重试。
  // manifest 是提交成功的标志：先写包，再以条件写入发布清单。
  await env.BUCKET.put(`${prefix}bundle.zip`, bundle, { httpMetadata: { contentType: "application/zip" } });
  const committed = await env.BUCKET.put(manifestKey, JSON.stringify(stored, null, 1), {
    onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
  });
  if (!committed) {
    const winner = await env.BUCKET.get(manifestKey);
    if (!winner) throw new Error("manifest disappeared");
    return duplicate(env, ctx, winner, manifest);
  }
  await indexSubmission(env, ctx, stored);
  return json(200, { ok: true, id: manifest.id });
}

/** 分页读当天已提交的编号；配额元数据与索引共用前缀，但不是反馈。 */
async function dailyIds(bucket, day) {
  const prefix = `days/${day}/`;
  const ids = [];
  let cursor;
  do {
    const listed = await bucket.list({ prefix, limit: 1000, cursor });
    ids.push(...listed.objects.map((o) => o.key.slice(prefix.length)).filter((id) => ID_RE.test(id)));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return ids;
}

/** 旧存储桶当天的索引也是配额：初始化时分页扫描，随后用 ETag 保护读改写。 */
async function reserveDaily(bucket, day, id, max) {
  const prefix = `days/${day}/`;
  const key = prefix + ".quota.json";
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await bucket.get(key);
    let ids = [];
    if (current) {
      ids = JSON.parse(await current.text());
      if (!Array.isArray(ids)) throw new Error("invalid daily quota");
    } else {
      ids = await dailyIds(bucket, day);
    }
    if (ids.includes(id)) return true;
    if (ids.length >= max) return false;
    try {
      const result = await bucket.put(key, JSON.stringify([...ids, id]), {
        onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: "*" },
      });
      if (result) return true;
    } catch (error) {
      // R2 单 key 每秒至多一次并发写；Workers 绑定把 10058 写在错误消息末尾。
      // 只重试限流错误，每次重新读取 ETag 和配额，不能复用已经过期的写入条件。
      if (error?.status !== 429 && !/\(10058\)$/.test(error?.message || "")) throw error;
      if (attempt === 11) return null;
      const delay = Math.min(1000 * 2 ** attempt, 2000) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return null; // 争用尚未消退，不是当天额度已满；让客户端稍后原样重试。
}

async function duplicate(env, ctx, existing, manifest) {
  let old = {};
  try {
    old = JSON.parse(await existing.text());
  } catch {
    old = {};
  }
  if (old.sha256 !== manifest.sha256) return json(409, { ok: false, error: "id_taken" });
  // 崩溃在清单写入与索引之间时，原样重试应该补全索引。
  await indexSubmission(env, ctx, old);
  return json(200, { ok: true, id: manifest.id, duplicate: true });
}

async function indexSubmission(env, ctx, stored) {
  const day = typeof stored.received_at === "string" && stored.received_at.slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !ID_RE.test(stored.id)) throw new Error("invalid stored manifest");
  const marker = await env.BUCKET.put(`days/${day}/${stored.id}`, "", { onlyIf: { etagDoesNotMatch: "*" } });
  if (!marker) return;
  const note = notify(env, stored);
  if (ctx && ctx.waitUntil) ctx.waitUntil(note);
  else await note;
}

function str(v, max) {
  return typeof v === "string" ? v.slice(0, max) : null;
}

/** 读请求体，超过 cap 字节就不读了，返回 null。 */
async function readCapped(request, cap) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** 清单和包对不对得上；有问题返回错误代码，没问题返回 null。 */
export async function checkSubmission(manifest, bundle, now) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return "bad_manifest";
  if (manifest.schema !== SCHEMA) return "bad_schema";
  const m = typeof manifest.id === "string" ? ID_RE.exec(manifest.id) : null;
  if (!m) return "bad_id";
  const idDay = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!Number.isFinite(idDay) || Math.abs(now.getTime() - idDay) > ID_MAX_DAYS * 86400_000) return "bad_id"; // 编号里的日期离今天太远
  if (!CATEGORIES.has(manifest.category)) return "bad_category";
  if (manifest.area !== undefined && manifest.area !== null && !AREAS.has(manifest.area)) return "bad_area";
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) return "bad_manifest";
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > DEFAULTS.MAX_FILES) {
    return "bad_files";
  }
  if (!manifest.files.every((f) => typeof f === "string" && FILE_RE.test(f)) || new Set(manifest.files).size !== manifest.files.length) return "bad_files";
  if (!manifest.files.includes("feedback.json")) return "bad_files";
  if (manifest.bytes !== bundle.length) return "size_mismatch";
  if ((await sha256Hex(bundle)) !== manifest.sha256) return "hash_mismatch";

  const entries = zipEntries(bundle);
  if (!entries) return "bad_zip";
  const names = entries.map((e) => e.name).sort();
  const want = [...manifest.files].sort();
  if (names.length !== want.length || names.some((n, i) => n !== want[i])) return "files_mismatch";
  if (entries.reduce((s, e) => s + e.size, 0) > DEFAULTS.MAX_UNPACKED) return "too_big_unpacked";
  if (!(await verifyPayloads(bundle, entries))) return "bad_zip";
  return null;
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 只接受客户端产生的普通、单卷 ZIP 文件。目录与本地文件头必须一致，不允许重叠、重复文件或特殊文件。 */
export function zipEntries(bytes) {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at) => view.getUint16(at, true);
  const u32 = (at) => view.getUint32(at, true);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === bytes.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0 || u16(eocd + 4) || u16(eocd + 6)) return null;
  const count = u16(eocd + 10);
  const start = u32(eocd + 16);
  if (count === 0 || count > DEFAULTS.MAX_FILES || u16(eocd + 8) !== count || start + u32(eocd + 12) !== eocd) return null;
  let at = start;
  const out = [], seen = new Set();
  const dec = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd || u32(at) !== 0x02014b50) return null;
    const flags = u16(at + 8), method = u16(at + 10), crc = u32(at + 16);
    const packed = u32(at + 20), size = u32(at + 24);
    const nameLen = u16(at + 28), extraLen = u16(at + 30), commentLen = u16(at + 32);
    const attr = u32(at + 38), offset = u32(at + 42);
    const type = (attr >>> 16) & 0xf000;
    const next = at + 46 + nameLen + extraLen + commentLen;
    if (next > eocd || u16(at + 34) || (flags & ~0x800) || ![0, 8].includes(method) ||
        (type !== 0 && type !== 0x8000) || (attr & 0x10) || offset + 30 > start) return null;
    if (u32(offset) !== 0x04034b50 || u16(offset + 6) !== flags || u16(offset + 8) !== method ||
        u32(offset + 14) !== crc || u32(offset + 18) !== packed || u32(offset + 22) !== size ||
        u16(offset + 26) !== nameLen) return null;
    const data = offset + 30 + nameLen + u16(offset + 28);
    if (data + packed > start || (method === 0 && packed !== size)) return null;
    let name;
    try {
      name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
      if (dec.decode(bytes.subarray(offset + 30, offset + 30 + nameLen)) !== name) return null;
    } catch {
      return null;
    }
    if (!FILE_RE.test(name) || seen.has(name)) return null;
    seen.add(name);
    out.push({ name, size, method, crc, offset, data, packed });
    at = next;
  }
  if (at !== eocd) return null;
  let end = 0;
  for (const entry of [...out].sort((a, b) => a.offset - b.offset)) {
    if (entry.offset !== end) return null;
    end = entry.data + entry.packed;
  }
  return end === start ? out : null;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

async function verifyPayloads(bytes, entries) {
  try {
    for (const entry of entries) {
      let stream = new Blob([bytes.subarray(entry.data, entry.data + entry.packed)]).stream();
      if (entry.method === 8) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
      const reader = stream.getReader();
      let size = 0, crc = 0xffffffff;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > entry.size) {
            await reader.cancel();
            return false;
          }
          for (const b of value) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ b) & 0xff];
        }
      } finally {
        reader.releaseLock();
      }
      if (size !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function keyPrefix(id) {
  const m = ID_RE.exec(id);
  return `feedback/${m[1]}/${m[2]}/${m[3]}/${id}/`;
}

// --- 通知 ------------------------------------------------------------------------------------

export function notifyText(m) {
  const kb = Math.max(1, Math.round(m.bytes / 1024));
  const extra = m.files.filter((f) => f !== "feedback.json" && f !== "session.md");
  return [
    `MaaPilot 新反馈 [${m.category}]` + (m.area ? ` 出在 ${m.area}` : ""),
    m.preview || "（没有预览）",
    "",
    `编号 ${m.id}`,
    `版本 ${m.maapilot || "?"} · ${kb} KB` + (extra.length ? ` · 另带 ${extra.join("、")}` : ""),
  ].join("\n");
}

/** 发 Telegram；没配 token 就不发。发不出去不影响收反馈。 */
async function notify(env, manifest) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    const send = env.TELEGRAM_FETCH || fetch;
    const r = await send(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // 纯文本：不给 parse_mode，预览里的符号不会被当成格式
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: notifyText(manifest), disable_web_page_preview: true }),
    });
    if (!r.ok) console.error("telegram", r.status);
  } catch (e) {
    console.error("telegram", e && e.message);
  }
}

// --- 开发者取回（要 ADMIN_TOKEN） ---------------------------------------------------------------

async function authorized(request, env) {
  const want = env.ADMIN_TOKEN;
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!want || !got) return false;
  // 比哈希：不泄露长度，比较时间也和内容无关
  const [a, b] = await Promise.all([sha256Hex(new TextEncoder().encode(want)), sha256Hex(new TextEncoder().encode(got))]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function adminGet(request, env, id) {
  if (!(await authorized(request, env))) return json(404, { ok: false, error: "not_found" });
  if (!ID_RE.test(id)) return json(404, { ok: false, error: "not_found" });
  const prefix = keyPrefix(id);
  if (!(await env.BUCKET.get(`${prefix}manifest.json`))) return json(404, { ok: false, error: "not_found" });
  const obj = await env.BUCKET.get(`${prefix}bundle.zip`);
  if (!obj) return json(404, { ok: false, error: "not_found" });
  return new Response(obj.body, {
    headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${id}.zip"` },
  });
}

async function adminList(request, env, url) {
  if (!(await authorized(request, env))) return json(404, { ok: false, error: "not_found" });
  const day = url.searchParams.get("day") || new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(400, { ok: false, error: "bad_day" });
  const ids = await dailyIds(env.BUCKET, day);
  const items = [];
  // R2 读请求彼此独立；有界并发保证不会一口气打开数百个请求，并保留列表顺序。
  for (let at = 0; at < ids.length; at += 6) {
    const batch = await Promise.all(ids.slice(at, at + 6).map(async (id) => {
      const m = await env.BUCKET.get(`${keyPrefix(id)}manifest.json`);
      return m ? JSON.parse(await m.text()) : null;
    }));
    items.push(...batch.filter((m) => m !== null));
  }
  return json(200, { ok: true, day, items });
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
