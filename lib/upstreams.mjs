/* 上游候选提取：从公开的 TVBox / 苹果CMS 清单里抽出「苹果CMS JSON 接口」。
 *
 * 只收 type=1（标准 MacCMS v10 JSON API）的条目；TVBox 的 type=3（jar 爬虫）
 * 与 type=0（直播/解析）在 App 里用不了，直接丢弃。
 *
 * 上游清单来自 maccms-source-checker 的 sources/upstreams.json，
 * 这里只取其中 3 个稳定且可匿名访问的仓库型上游（见 UPSTREAMS）。
 */

import { normalize, isValid } from './probe.mjs';

export const UPSTREAMS = [
  {
    name: 'applecms-sources',
    url: 'https://raw.githubusercontent.com/andywe0921-ops/applecms-sources/master/applecms_sources.json',
    comment: '作者脚本每日实测更新，命中率最高',
  },
  {
    name: 'gao-0825',
    url: 'https://raw.githubusercontent.com/gaotianliuyun/gao/master/0825.json',
    comment: '8.2k star 的 TVBox 配置仓，只取其中 type=1 的标准接口',
  },
];

/** 读文本并容忍 BOM（部分上游带 UTF-8 BOM，直接 JSON.parse 会抛错）。 */
async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = (await res.text()).replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

/** 兼容各种顶层形状，取出条目数组。 */
function entriesOf(obj) {
  if (Array.isArray(obj)) return obj;
  for (const k of ['apis', 'sources', 'sites', 'data', 'list']) {
    if (Array.isArray(obj?.[k])) return obj[k];
  }
  return [];
}

/**
 * 拉取全部上游，返回去重后的候选。
 * @returns {Promise<{candidates:Array<{name:string,url:string,from:string}>, report:Array}>}
 */
export async function collectCandidates() {
  const byKey = new Map();
  const report = [];

  for (const up of UPSTREAMS) {
    let obj;
    try {
      obj = await fetchJson(up.url);
    } catch (e) {
      report.push({ upstream: up.name, ok: false, raw: 0, accepted: 0, error: String(e.message || e) });
      continue;
    }
    const arr = entriesOf(obj);
    let accepted = 0;

    for (const e of arr) {
      if (!e || typeof e !== 'object') continue;
      const url = String(e.api ?? e.url ?? e.base ?? '').trim();
      if (!isValid(url)) continue;

      // type=1 才是标准苹果CMS JSON 接口；缺 type 的按 1 处理（applecms-sources 不带 type）
      const t = e.type;
      if (t !== undefined && t !== null && String(t) !== '1') continue;

      const key = normalize(url);
      if (byKey.has(key)) continue;
      byKey.set(key, {
        name: String(e.name ?? '').trim(),
        url,
        from: up.name,
      });
      accepted++;
    }
    report.push({ upstream: up.name, ok: true, raw: arr.length, accepted, error: '' });
  }

  return { candidates: [...byKey.values()], report };
}
