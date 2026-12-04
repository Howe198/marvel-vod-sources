/* 点播源探测核心：与 iOS App 的 VodClient.check() 完全同口径。
 *
 * 口径来源（marvel-ios/MarvelChecklist/VodClient.swift）：
 *   · URL：base 上追加 ac=detail / wd=<词> / pg=1 / at=json
 *   · UA：iPhone Safari 17.0；Accept：application/json, text/plain, 通配
 *   · 超时：15s
 *   · 判定：HTTP 2xx 且能解析出 list（root.list / root.data.list / 顶层数组）→ ok
 *           解析不出 list → invalid；网络或 HTTP 失败 → unreachable
 *   · 注意：list 为空数组时 App 仍判 ok（与 App 一致，不改口径）
 *
 * 额外记录（App 不做、但对维护清单有用）：
 *   · hits：搜索命中条数。0 表示「接口活着但搜不到东西」，仍算 ok（App 口径）
 *   · ms：响应耗时
 *   · titles：命中的片名集合，用于同库检测
 */

export const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
export const ACCEPT = 'application/json, text/plain, */*';
export const TIMEOUT_MS = 15000;

/** 与 VodImport.normalize 同规则：scheme/host 小写、去默认端口、去末尾 /。 */
export function normalize(raw) {
  const t = String(raw || '').trim();
  try {
    const u = new URL(t);
    let s = `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}`;
    if (u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))) {
      s += `:${u.port}`;
    }
    s += u.pathname + u.search;
    while (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return t.toLowerCase();
  }
}

/** 与 VodImport.isValid 同规则：必须是 http(s) 且能解析出域名。 */
export function isValid(raw) {
  const t = String(raw || '').trim();
  try {
    const u = new URL(t);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

/** 从任意 JSON 形状里取出 list，与 VodClient.parseList 的三个分支一致。 */
export function extractList(obj) {
  if (!obj) return null;
  if (Array.isArray(obj)) return obj;
  if (Array.isArray(obj.list)) return obj.list;
  if (obj.data && Array.isArray(obj.data.list)) return obj.data.list;
  return null;
}

/** 取片名，兼容 vod_name / name。 */
export function titleOf(item) {
  if (!item || typeof item !== 'object') return '';
  return String(item.vod_name ?? item.name ?? '').trim();
}

/**
 * 探测一个源。
 * @returns {{status:'ok'|'invalid'|'unreachable', hits:number, ms:number, titles:string[], reason:string}}
 */
export async function probe(base, word = '测试') {
  const started = Date.now();
  const out = { status: 'unreachable', hits: 0, ms: 0, titles: [], reason: '' };

  let url;
  try {
    url = new URL(base);
  } catch {
    out.reason = '地址无法解析';
    return out;
  }
  url.searchParams.set('ac', 'detail');
  url.searchParams.set('wd', word);
  url.searchParams.set('pg', '1');
  url.searchParams.set('at', 'json');

  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: ACCEPT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    });
    out.ms = Date.now() - started;

    if (!res.ok) {
      out.reason = `HTTP ${res.status}`;
      return out;
    }
    const text = await res.text();
    let obj;
    try {
      obj = JSON.parse(text);
    } catch {
      out.status = 'invalid';
      out.reason = '响应不是 JSON';
      return out;
    }
    const list = extractList(obj);
    if (!list) {
      out.status = 'invalid';
      out.reason = '解析不出 list 字段';
      return out;
    }
    out.status = 'ok';
    out.hits = list.length;
    out.titles = list.map(titleOf).filter(Boolean);
    if (out.hits === 0) out.reason = '能解析但搜不到内容';
    return out;
  } catch (e) {
    out.ms = Date.now() - started;
    const name = e?.cause?.code || e?.name || 'ERROR';
    out.reason = String(name).replace(/^UND_ERR_/, '');
    return out;
  }
}

/** 限并发执行，保持结果顺序。 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 两个片名集合的 Jaccard 相似度。 */
export function jaccard(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / new Set([...A, ...B]).size;
}
