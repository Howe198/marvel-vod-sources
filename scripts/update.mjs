/* 点播源清单维护：测活 → 剔除失效 → 观察候选 → 自动转正 → 写回 sources.json
 *
 * 两种运行模式（2026-12-07 拆分）：
 *  · 完整维护（默认）：每周一北京时间 04:47，.github/workflows/update.yml
 *    测活 + 剔除 + 取上游候选 + 观察池复测 + 自动转正 + 清理 + 写 report.md
 *  · 轻量测活（--probe-only）：每天北京时间 04:17，.github/workflows/probe.yml
 *    只做测活 + 失败累计 + 连续 3 天移出；不读不写 candidates.json、不请求上游、
 *    不写 report.md、不动观察池。无移出且失败计数无变化时一个文件都不写。
 *
 * 为什么要拆：失败天数是「每跑一次 +1」，若只把 cron 改成每周，
 * 「连续 3 天失败移出」会退化成 3 周，而 App 只同步不探测，死源会长期留在列表里。
 * 所以失效剔除必须保持每天粒度，新增源降到每周。
 *
 * 【三条硬规则】
 *  1. 探测口径与 App 的 VodClient.check() 完全一致（见 lib/probe.mjs）。
 *     App 判 ok 的源这里也必须判 ok，否则清单会比 App 里的实际情况更悲观。
 *  2. 连续 3 天失败才移出清单，不是「连续 3 次」。单次网络抖动不该杀源。
 *  3. 任何环节失败都不得产出空清单：探测全部失败时保留原清单不动。
 *
 * 【自动转正的观察期】
 *  · 候选先进入 candidates.json（观察池），连续存活满 OBSERVE_DAYS 天才自动进清单
 *  · 探测必须搜到 ≥ MIN_HITS 条（只搜到 1 条的多半是残库，不自动进清单）
 *  · 自动模式比人工模式更保守：单次转正、总量、移出都有上限（见下方常量）
 *
 * 【观察池的「挂起」（2026-12 补丁）】
 *  · 入池去重除 URL 外还按 host：清单/观察池里已有同域名的不再进池，
 *    本轮候选内部同域名也只留第一条（在探测前就过滤，省请求）。
 *  · 转正时若名字与清单现有源重名（不同域名），加数字后缀：「量子资源」→「量子资源2」。
 *    不同域名可能真是不同站，重名不跳过，同库判定才是真正的把关。
 *  · lowHits：能连上但搜不到 ≥ MIN_HITS 条 → 挂起 HOLD_REPROBE_DAYS 天，期间不探测
 *  · sameLib：转正判定时发现与清单现有源同库 → 挂起并记下参照源 URL；
 *    参照源此后被移出清单 → 清除挂起，下一轮恢复判定（不永久拉黑：被参照的源
 *    将来可能被移出，这些候选届时仍有价值）
 *  · 池子上限 POOL_MAX，超出按 (okDays 升序, hits 升序, firstSeenAt 升序) 淘汰最弱的，
 *    不拉黑、不记冷却。
 *
 * 用法：
 *   node scripts/update.mjs                完整维护（每周定时任务用）
 *   node scripts/update.mjs --probe-only   轻量测活（每天定时任务用）
 *   node scripts/update.mjs --dry-run      只报告，不写文件（可与 --probe-only 叠加）
 *   node scripts/selfcheck.mjs             纯假数据自测（不联网）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probe, mapLimit, normalize, jaccard } from '../lib/probe.mjs';
import { collectCandidates } from '../lib/upstreams.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');
const PROBE_ONLY = process.argv.includes('--probe-only');

const SOURCES = path.join(ROOT, 'sources.json');
const STATE = path.join(ROOT, 'state.json');
const CANDIDATES = path.join(ROOT, 'candidates.json');
const REPORT = path.join(ROOT, 'report.md');

/* ---------- 阈值：集中在这里，改一行即可 ---------- */

// 候选要在观察池里连续存活这么多天，才自动转正
export const OBSERVE_DAYS = 2;
// 自动转正要求探测搜到 ≥ 这么多条（搜到 1 条的多半是残库，不自动进清单）
export const MIN_HITS = 3;
// 单次运行最多转正几个（自动模式比人工模式更保守）
export const MAX_ADD_PER_RUN = 3;
// 清单总条数上限，达到后不再新增（防无限膨胀）
export const MAX_TOTAL = 40;
// 单次运行最多移出几个，超过视为异常（熔断）
export const MAX_DROP_PER_RUN = 5;
// 清单条数不得跌破这个数（熔断）
export const MIN_TOTAL = 15;

// 观察池条数上限（兜底，防止 unforeseen 增长；超出按最弱淘汰）
export const POOL_MAX = 20;
// 被「挂起」的条目每多少天复测一次
export const HOLD_REPROBE_DAYS = 7;

const CONCURRENCY = 3;          // 与 App 导入时的限并发一致
const PROBE_WORD = '测试';      // 与 App 检测用的词一致
const SAME_LIB_WORD = '三体';   // 同库比对用的词（片名辨识度高）
const SAME_LIB_JACCARD = 0.6;
const FAIL_DAYS_TO_DROP = 3;    // 连续失败多少天才移出清单
const PRUNE_DAYS = 14;          // 观察池里连续失效多少天就清理

// HTTP 401/403/429 = 源站主动拒绝这个 IP，不是源坏了（GitHub runner 在境外）。
const GEO_BLOCKED_RE = /^HTTP (401|403|429)\b/;

const log = (...a) => console.log(...a);
const today = () => new Date().toISOString().slice(0, 10);

const hostOf = (u) => {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const onlyNameUrl = (s) => ({ name: s.name, url: s.url });

/** 按 URL 合并流水账：同 URL 只留最新一条。 */
export function mergeByUrl(list, items) {
  const out = (list || []).slice();
  for (const it of items) {
    const k = normalize(it.url);
    const i = out.findIndex((x) => normalize(x.url) === k);
    if (i >= 0) out[i] = it;
    else out.push(it);
  }
  return out;
}

/** 日期加 N 天，返回 YYYY-MM-DD。 */
export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/* ---------- 观察池：纯函数（便于自测用假数据钉边界） ---------- */

/**
 * 用本轮探测结果更新一条观察池记录（含挂起状态）。
 * · ok 且 hits ≥ MIN_HITS：okDays + 1（同一天不重复加）、更新 lastOkAt、清除挂起
 * · ok 但 hits 不足：okDays 不增，记/续 lowHits 挂起（距上次复测日再推 7 天）
 * · 失败：okDays 归零、记录 firstFailedAt，挂起状态保持原样
 */
export function observeEntry(entry, res, day) {
  const next = { ...entry };
  next.hits = res.hits || 0;
  const hold = entry.hold;
  const hitOk = res.status === 'ok' && next.hits >= MIN_HITS;

  if (res.status === 'ok') {
    delete next.firstFailedAt;
    if (hitOk) {
      if (next.lastOkAt !== day) next.okDays = (next.okDays || 0) + 1;
      next.lastOkAt = day;
      delete next.hold;
    } else {
      next.okDays = next.okDays || 0;
      next.hold = {
        kind: 'lowHits',
        since: hold && hold.kind === 'lowHits' ? hold.since : day,
        nextProbeAt: addDays(day, HOLD_REPROBE_DAYS),
      };
    }
  } else {
    next.okDays = 0;
    next.firstFailedAt = next.firstFailedAt || day;
    if (hold) next.hold = { ...hold };
  }
  return next;
}

/** 观察期满且命中数达标的候选（挂起中的不参与转正），按观察天数、命中数排序。 */
export function eligibleForPromotion(pool) {
  return pool
    .filter((e) => !e.hold)
    .filter((e) => (e.okDays || 0) >= OBSERVE_DAYS && (e.hits || 0) >= MIN_HITS)
    .sort((a, b) => (b.okDays - a.okDays) || (b.hits - a.hits)
      || String(a.firstSeenAt || '').localeCompare(String(b.firstSeenAt || '')));
}

/** 条目本轮是否挂起（持有 hold 且未到复测日）。 */
export function isHeld(entry, day) {
  return !!(entry && entry.hold && entry.hold.nextProbeAt && entry.hold.nextProbeAt > day);
}

/** 给同库候选记挂起，并记下被判定同库的参照源 URL。 */
export function holdForSameLib(entry, sameAs, day) {
  return {
    ...entry,
    hold: {
      kind: 'sameLib',
      since: entry.hold && entry.hold.kind === 'sameLib' ? entry.hold.since : day,
      nextProbeAt: addDays(day, HOLD_REPROBE_DAYS),
      sameAs,
    },
  };
}

/** 同库挂起的参照源已不在清单 → 清除挂起（不拉黑，下一轮恢复正常探测与判定）。 */
export function releaseGoneHold(entry, liveUrls) {
  if (!entry.hold || entry.hold.kind !== 'sameLib' || !entry.hold.sameAs) return entry;
  if (liveUrls.has(normalize(entry.hold.sameAs))) return entry;
  const next = { ...entry };
  delete next.hold;
  return next;
}

/**
 * 候选进池前的去重（纯函数）。
 * 依次剔除：URL 已在清单/观察池/刚移出、被人工拉黑（URL 或域名）、
 * 域名已在清单或观察池、本轮候选内部域名重复（只留第一条）。
 * @returns {{fresh:Array, stats:{dupUrl:number, blocked:number, sameHostInList:number,
 *   sameHostInPool:number, dupHostInRound:number}}}
 */
export function filterFreshCandidates(candidates, {
  urls = new Set(), hosts = new Set(), poolUrls = new Set(), poolHosts = new Set(),
  blockedUrls = new Set(), blockedHosts = new Set(),
} = {}) {
  const fresh = [];
  const seenHosts = new Set();
  const stats = { dupUrl: 0, blocked: 0, sameHostInList: 0, sameHostInPool: 0, dupHostInRound: 0 };

  for (const c of candidates) {
    const k = normalize(c.url);
    const h = hostOf(c.url);
    if (urls.has(k) || poolUrls.has(k)) { stats.dupUrl++; continue; }
    if (blockedUrls.has(k) || (h && blockedHosts.has(h))) { stats.blocked++; continue; }
    if (h && hosts.has(h)) { stats.sameHostInList++; continue; }
    if (h && poolHosts.has(h)) { stats.sameHostInPool++; continue; }
    if (h && seenHosts.has(h)) { stats.dupHostInRound++; continue; }
    if (h) seenHosts.add(h);
    fresh.push(c);
  }
  return { fresh, stats };
}

/** 转正改名：与清单现有名字完全相同时加数字后缀，已占用就继续往后找。 */
export function uniqueName(name, takenNames) {
  if (!takenNames.has(name)) return name;
  let i = 2;
  while (takenNames.has(`${name}${i}`)) i += 1;
  return `${name}${i}`;
}

/** 观察池超出上限时淘汰最弱的（okDays/hits/首次发现升序），不拉黑、不记冷却。 */
export function enforcePoolCap(pool, max = POOL_MAX) {
  if (pool.length <= max) return { kept: pool, evicted: [] };
  const ranked = pool.slice().sort((a, b) => ((a.okDays || 0) - (b.okDays || 0))
    || ((a.hits || 0) - (b.hits || 0))
    || String(a.firstSeenAt || '').localeCompare(String(b.firstSeenAt || '')));
  const evicted = ranked.slice(0, pool.length - max);
  const evictedSet = new Set(evicted);
  return { kept: pool.filter((e) => !evictedSet.has(e)), evicted };
}

/** 是否达到移出阈值的连续失败天数。 */
export function shouldDrop(failDays) {
  return failDays >= FAIL_DAYS_TO_DROP;
}

/** 是否是「源站拒绝 runner IP」的响应（401/403/429，不计失败）。 */
export function isGeoBlocked(res) {
  return res.status === 'unreachable' && GEO_BLOCKED_RE.test(res.reason || '');
}

/** 熔断检查：返回空字符串表示可以继续。 */
export function checkCircuit({ aliveCount, droppedCount, keptCount }) {
  if (aliveCount === 0) return '全部探测失败（无源存活）';
  if (droppedCount > MAX_DROP_PER_RUN) {
    return `本次移出 ${droppedCount} 个，超过熔断阈值 ${MAX_DROP_PER_RUN}`;
  }
  if (keptCount < MIN_TOTAL) {
    return `移出后清单仅 ${keptCount} 个，低于下限 ${MIN_TOTAL}`;
  }
  return '';
}

/** 写盘前自检：清单条目只允许 name + url。返回错误描述或空字符串。 */
export function selfCheckSources(list) {
  for (const s of list) {
    if (!s || typeof s.name !== 'string' || typeof s.url !== 'string') {
      return `清单条目缺少 name/url：${JSON.stringify(s)}`;
    }
    const extra = Object.keys(s).filter((k) => k !== 'name' && k !== 'url');
    if (extra.length) return `清单条目 ${s.name} 含多余字段 ${extra.join(',')}`;
  }
  return '';
}

/** 写盘并读回校验；不一致就回滚到写前快照并抛错。 */
export function writeAndVerify(paths, kept, state, pool, reportText) {
  const snap = {
    sources: fs.existsSync(paths.sources) ? fs.readFileSync(paths.sources, 'utf8') : null,
    state: fs.existsSync(paths.state) ? fs.readFileSync(paths.state, 'utf8') : null,
    pool: fs.existsSync(paths.pool) ? fs.readFileSync(paths.pool, 'utf8') : null,
    report: fs.existsSync(paths.report) ? fs.readFileSync(paths.report, 'utf8') : null,
  };
  const restore = () => {
    for (const [key, file] of [['sources', paths.sources], ['state', paths.state],
      ['pool', paths.pool], ['report', paths.report]]) {
      if (snap[key] == null) {
        try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      } else {
        fs.writeFileSync(file, snap[key], 'utf8');
      }
    }
  };

  fs.writeFileSync(paths.sources, JSON.stringify(kept, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.state, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.pool, JSON.stringify(pool, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.report, reportText, 'utf8');

  const back = readJson(paths.sources, null);
  if (!back || JSON.stringify(back) !== JSON.stringify(kept)) {
    restore();
    throw new Error('写盘后读回校验失败：sources.json 与内存不一致，已回滚到写前快照');
  }
  return true;
}

/**
 * 轻量模式写盘：只写 sources.json（仅当有移出）与 state.json，读回校验失败即回滚。
 * 绝不触碰 candidates.json 与 report.md。
 */
export function writeProbeOnly(paths, { kept, state, writeSources }) {
  const snap = {
    sources: fs.existsSync(paths.sources) ? fs.readFileSync(paths.sources, 'utf8') : null,
    state: fs.existsSync(paths.state) ? fs.readFileSync(paths.state, 'utf8') : null,
  };
  const restore = () => {
    for (const [key, file] of [['sources', paths.sources], ['state', paths.state]]) {
      if (snap[key] == null) {
        try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      } else {
        fs.writeFileSync(file, snap[key], 'utf8');
      }
    }
  };

  if (writeSources) fs.writeFileSync(paths.sources, JSON.stringify(kept, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.state, JSON.stringify(state, null, 2) + '\n', 'utf8');

  if (writeSources) {
    const back = readJson(paths.sources, null);
    if (!back || JSON.stringify(back) !== JSON.stringify(kept)) {
      restore();
      throw new Error('写盘后读回校验失败：sources.json 与内存不一致，已回滚到写前快照');
    }
  }
  const backState = readJson(paths.state, null);
  if (!backState || JSON.stringify(backState) !== JSON.stringify(state)) {
    restore();
    throw new Error('写盘后读回校验失败：state.json 与内存不一致，已回滚到写前快照');
  }
  return true;
}

/**
 * 周报里要列出的移出记录：上次完整维护之后被移出的源。
 * 周中由轻量模式移出的源不会在周报里消失。
 * prevFullRunAt 为空（首次切换）时列出历史全部。
 */
export function droppedSince(dropped, prevFullRunAt) {
  const list = (dropped || []).filter((d) => d && d.droppedAt);
  if (!prevFullRunAt) return list;
  return list.filter((d) => String(d.droppedAt) > String(prevFullRunAt));
}

/* ---------- 主流程 ---------- */

/**
 * 测活 + 失败累计 + 移出判定（两种模式共用，不写任何文件）。
 * 保留原清单顺序：失败的源也留在原位，不因为「保留观察」被挪到末尾。
 */
async function assessSources(sources, state, day) {
  const probed = await mapLimit(sources, CONCURRENCY, async (s) => {
    const r = await probe(s.url, PROBE_WORD);
    return { ...s, ...r };
  });

  const alive = [];
  const dead = [];
  const geoBlocked = []; // 疑似「只对 runner 的 IP 拒绝」，不算源失效
  for (const p of probed) {
    const key = normalize(p.url);
    const prev = state.fails[key] || { days: 0, last: '' };

    if (isGeoBlocked(p)) {
      geoBlocked.push(p);
      continue; // 不动 fail 计数，保持原状
    }

    if (p.status === 'ok') {
      alive.push(p);
      if (prev.days > 0) state.fails[key] = { days: 0, last: day };
    } else {
      const days = prev.last === day ? prev.days : prev.days + 1;
      state.fails[key] = { days, last: day };
      dead.push({ ...p, failDays: days });
    }
  }

  const dropped = dead.filter((d) => shouldDrop(d.failDays));
  const keptDead = dead.filter((d) => d.failDays < FAIL_DAYS_TO_DROP);

  const keptKeys0 = new Set(alive.map((s) => normalize(s.url))
    .concat(keptDead.map((s) => normalize(s.url)))
    .concat(geoBlocked.map((s) => normalize(s.url))));
  const keptBase = sources.filter((s) => keptKeys0.has(normalize(s.url))).map(onlyNameUrl);

  return { probed, alive, dead, geoBlocked, dropped, keptDead, keptBase };
}

async function main() {
  const sources = readJson(SOURCES, null);
  if (!Array.isArray(sources) || sources.length === 0) {
    log('✗ sources.json 读不到或为空，中止（不产出空清单）');
    process.exit(1);
  }
  const state = readJson(STATE, { fails: {}, dropped: [], added: [], blocked: [] });
  state.fails = state.fails || {};
  state.dropped = state.dropped || [];
  state.added = state.added || [];
  state.blocked = state.blocked || [];
  const stateBefore = JSON.stringify(state);
  const prevFullRunAt = state.lastFullRunAt || ''; // 轻量模式不写这个字段
  const oldPool = PROBE_ONLY ? [] : readJson(CANDIDATES, []);
  const day = today();

  log(`== ${PROBE_ONLY ? '每日测活（轻量）' : '每周完整维护'} ${day}${DRY ? '（dry-run）' : ''} ==`);
  log(`现有源 ${sources.length} 个\n`);

  // ---------- 1. 测活（两种模式共用） ----------
  log('--- 1. 测活（App 同口径）---');
  const { probed, alive, dead, geoBlocked, dropped, keptDead, keptBase } =
    await assessSources(sources, state, day);

  for (const p of probed) {
    const tag = p.status === 'ok' ? '可用  ' : p.status === 'invalid' ? '格式不对' : '连不上';
    const extra = p.status === 'ok' ? (p.hits > 0 ? `搜到 ${p.hits} 条` : '搜不到内容') : p.reason;
    log(`  ${tag}  ${String(p.ms).padStart(5)}ms  ${p.name}  ${extra}`);
  }

  log(`\n可用 ${alive.length} / 本次失败 ${dead.length}`);
  log(`  其中达到 ${FAIL_DAYS_TO_DROP} 天、移出清单：${dropped.length} 个`);
  log(`  未达阈值、保留观察：${keptDead.length} 个`);
  if (geoBlocked.length) {
    log(`  被源站拒绝（403/429 等，疑似 runner IP 被限，不计入失败）：${geoBlocked.length} 个`);
    for (const g of geoBlocked) log(`    ${g.name}  ${g.reason}`);
  }

  if (keptBase.length === 0) {
    log('\n✗ 探测后无源存活，中止写入（保留原清单）');
    process.exit(1);
  }

  // ---------- 轻量模式到此为止：只测活与剔除，不碰观察池 / 上游 / 报告 ----------
  if (PROBE_ONLY) {
    finishProbeOnly({ sources, state, day, alive, dropped, keptBase, stateBefore });
    return;
  }

  // ---------- 2. 取上游候选 + 护栏 ----------
  log('\n--- 2. 补充候选（带护栏）---');
  const { candidates, report: upReport } = await collectCandidates();
  for (const r of upReport) {
    log(`  上游 ${r.upstream}: ${r.ok ? `原始 ${r.raw} → 接受 ${r.accepted}` : `失败（${r.error}）`}`);
  }

  // 自动模式也一样要过护栏：同 URL、同域名（清单/观察池/刚移出）、同库、拉黑都不进池。
  const liveHosts = new Set(keptBase.map((s) => hostOf(s.url)).filter(Boolean));
  const droppedHosts = new Set(dropped.map((d) => hostOf(d.url)).filter(Boolean));
  const existingKeys = new Set(keptBase.map((s) => normalize(s.url)));
  const droppedKeys = new Set(dropped.map((d) => normalize(d.url)));
  const blockedKeys = new Set(state.blocked.map((b) => normalize(b.url)));
  const blockedHosts = new Set(state.blocked.map((b) => hostOf(b.url)).filter(Boolean));

  const poolExisting = oldPool.map((e) => ({ firstSeenAt: day, ...e }));
  const poolNew = [];
  const poolUrlKeys = new Set(poolExisting.map((e) => normalize(e.url)));
  const poolHostKeys = new Set(poolExisting.map((e) => hostOf(e.url)).filter(Boolean));

  const urlKeys = new Set([...existingKeys, ...droppedKeys]);
  const { fresh, stats } = filterFreshCandidates(candidates, {
    urls: urlKeys,
    hosts: new Set([...liveHosts, ...droppedHosts]),
    poolUrls: poolUrlKeys,
    poolHosts: poolHostKeys,
    blockedUrls: blockedKeys,
    blockedHosts,
  });
  log(`  去重后候选 ${candidates.length} 个，其中清单/观察池里没有的 ${fresh.length} 个`
    + (stats.sameHostInList ? `（另有 ${stats.sameHostInList} 个同域名已在清单/刚移出）` : '')
    + (stats.sameHostInPool ? `（另有 ${stats.sameHostInPool} 个同域名已在观察池）` : '')
    + (stats.dupHostInRound ? `（另有 ${stats.dupHostInRound} 个本轮同域名重复，只留第一条）` : '')
    + (stats.blocked ? `（另有 ${stats.blocked} 个已被人工拉黑）` : ''));

  // 新候选必须先通过 App 同口径探测且 hits > 0，才进观察池。
  const freshTested = await mapLimit(fresh, CONCURRENCY, async (c) => ({
    ...c,
    ...(await probe(c.url, PROBE_WORD)),
  }));
  const freshOk = freshTested.filter((c) => c.status === 'ok' && c.hits > 0);
  const freshBlocked = freshTested.filter((c) => isGeoBlocked(c));
  log(`  通过探测且搜得到内容：${freshOk.length} 个`);
  if (freshBlocked.length) {
    log(`  另有 ${freshBlocked.length} 个候选被源站拒绝（403/429），无法在 runner 上判定，跳过：`
      + freshBlocked.map((b) => b.name || b.url).join('、'));
  }

  for (const c of freshOk) {
    const nm = c.name || new URL(c.url).hostname;
    const entry = {
      name: nm,
      url: c.url,
      from: c.from,
      firstSeenAt: day,
      lastOkAt: day,
      okDays: c.hits >= MIN_HITS ? 1 : 0,
      hits: c.hits,
    };
    // 第一天就命中不足的，同样挂起，别每天打源站。
    if (c.hits < MIN_HITS) {
      entry.hold = { kind: 'lowHits', since: day, nextProbeAt: addDays(day, HOLD_REPROBE_DAYS) };
    }
    poolNew.push(entry);
    poolUrlKeys.add(normalize(c.url));
    const h = hostOf(c.url);
    if (h) poolHostKeys.add(h);
  }

  // ---------- 3. 观察池本轮复测 ----------
  // 只复测「上一轮就在池里」且没被挂起的候选；挂了同一库但参照源已不在清单的，
  // 本轮先解除挂起（下一轮恢复正常探测），也不打源站。
  log('\n--- 3. 观察池复测 ---');
  const liveKeys = new Set(keptBase.map((s) => normalize(s.url)));
  const toProbe = [];
  const carried = [];
  for (const raw of poolExisting) {
    const e = releaseGoneHold(raw, liveKeys);
    if (e !== raw) {
      carried.push(e);
      log(`  解除挂起 ${e.name}：参照源已不在清单，下一轮恢复判定`);
      continue;
    }
    if (isHeld(e, day)) { carried.push(e); continue; }
    toProbe.push(e);
  }
  const heldSkipped = carried.filter((e) => e.hold);
  if (heldSkipped.length) {
    log(`  挂起跳过 ${heldSkipped.length} 个（未到复测日，本轮不探测）：`
      + heldSkipped.map((e) => e.name).join('、'));
  }

  const poolProbed = await mapLimit(toProbe, CONCURRENCY, async (e) => ({
    entry: e,
    res: await probe(e.url, PROBE_WORD),
  }));
  let poolOut = poolProbed.map(({ entry, res }) => observeEntry(entry, res, day)).concat(poolNew, carried);
  for (const p of poolProbed) {
    const e = p.entry;
    const r = p.res;
    const tag = r.status === 'ok' ? (r.hits >= MIN_HITS ? '达标' : '命中不足') : '失败';
    log(`  ${tag.padEnd(4)} okDays=${String(e.okDays || 0).padStart(2)} hits=${String(r.hits || 0).padStart(2)} ${e.name}`
      + (r.status === 'ok' ? '' : `（${r.reason}）`));
  }

  // 已在清单里的候选（例如被人工合并）从观察池移除，避免重复。
  poolOut = poolOut.filter((e) => !liveKeys.has(normalize(e.url)));

  // ---------- 4. 自动转正 ----------
  log('\n--- 4. 自动转正 ---');
  const eligible = eligibleForPromotion(poolOut);
  const room = Math.max(0, MAX_TOTAL - keptBase.length);
  const cap = Math.min(MAX_ADD_PER_RUN, room);
  const promotions = [];
  const skippedPromotions = [];
  const sameLibHolds = new Map(); // URL → { sameAs, name }

  if (eligible.length && cap > 0) {
    // 同库判断要用现有清单的片名指纹；只在确实有候选可转正时才去探测。
    const keptFp = (await mapLimit(keptBase, CONCURRENCY, async (s) => ({
      url: s.url,
      name: s.name,
      titles: (await probe(s.url, SAME_LIB_WORD)).titles,
    }))).filter((f) => f.titles.length > 0);

    const keptKeys2 = new Set(keptBase.map((s) => normalize(s.url)));
    const keptHosts2 = new Set(keptBase.map((s) => hostOf(s.url)).filter(Boolean));
    const takenNames = new Set(keptBase.map((s) => s.name));

    for (const e of eligible) {
      if (promotions.length >= cap) {
        skippedPromotions.push({ e, why: `达到单次上限 ${cap}` });
        continue;
      }
      const key = normalize(e.url);
      const host = hostOf(e.url);
      if (keptKeys2.has(key)) { skippedPromotions.push({ e, why: '已在清单里（URL 相同）' }); continue; }
      if (host && keptHosts2.has(host)) { skippedPromotions.push({ e, why: `域名 ${host} 已在清单里` }); continue; }

      const titles = (await probe(e.url, SAME_LIB_WORD)).titles;
      if (titles.length > 0) {
        const same = keptFp.find((f) => jaccard(titles, f.titles) >= SAME_LIB_JACCARD);
        if (same) {
          skippedPromotions.push({ e, why: `与 ${same.name} 同库（Jaccard ${jaccard(titles, same.titles).toFixed(2)}）` });
          sameLibHolds.set(key, { sameAs: same.url, name: same.name });
          log(`  挂起 ${e.name}：与 ${same.name} 同库，${HOLD_REPROBE_DAYS} 天后复测`);
          continue;
        }
        keptFp.push({ url: e.url, name: e.name, titles });
      }

      const name = uniqueName(e.name, takenNames);
      if (name !== e.name) log(`  ✓ 转正 ${e.name} → 改名 ${name}（清单里已有同名源）`);
      else log(`  ✓ 转正 ${e.name}（${e.from}，hits=${e.hits}，观察 ${e.okDays} 天）`);
      takenNames.add(name);
      promotions.push({ ...e, name, titles });
      keptKeys2.add(key);
      if (host) keptHosts2.add(host);
    }
    for (const s of skippedPromotions) {
      if (!sameLibHolds.has(normalize(s.e.url))) log(`  跳过 ${s.e.name}：${s.why}`);
    }
  } else if (eligible.length && cap <= 0) {
    log(`  已有 ${keptBase.length} 个，达到总量上限 ${MAX_TOTAL}，本次不再新增`);
  } else {
    log('  没有观察期满的候选');
  }

  // 同库判定 → 真正落到池子里记挂起（改名只在转正时做，池里保持原名）。
  if (sameLibHolds.size) {
    poolOut = poolOut.map((e) => {
      const h = sameLibHolds.get(normalize(e.url));
      return h ? holdForSameLib(e, h.sameAs, day) : e;
    });
  }

  const promotedKeys = new Set(promotions.map((p) => normalize(p.url)));
  poolOut = poolOut.filter((e) => !promotedKeys.has(normalize(e.url)));

  // ---------- 5. 清理观察池 + 上限兜底 ----------
  const dayMs = Date.parse(day);
  const keptPoolRaw = [];
  let pruned = 0;
  for (const e of poolOut) {
    const failed = e.okDays === 0 && e.firstFailedAt;
    const age = failed ? Math.round((dayMs - Date.parse(e.firstFailedAt)) / 86400000) : 0;
    if (failed && age >= PRUNE_DAYS) {
      pruned++;
      log(`  清理观察池 ${e.name}（已失效 ${age} 天）`);
      continue;
    }
    keptPoolRaw.push({
      name: e.name,
      url: e.url,
      from: e.from,
      firstSeenAt: e.firstSeenAt,
      ...(e.lastOkAt ? { lastOkAt: e.lastOkAt } : {}),
      okDays: e.okDays || 0,
      hits: e.hits || 0,
      ...(e.firstFailedAt ? { firstFailedAt: e.firstFailedAt } : {}),
      ...(e.hold ? { hold: e.hold } : {}),
    });
  }
  const { kept: keptPool, evicted } = enforcePoolCap(keptPoolRaw);
  if (evicted.length) {
    log(`  观察池超过 ${POOL_MAX} 条，淘汰最弱 ${evicted.length} 个：`
      + evicted.map((e) => `${e.name}（okDays=${e.okDays} hits=${e.hits}）`).join('、'));
  }

  // ---------- 6. 熔断与写回 ----------
  const kept = keptBase.concat(promotions.map(onlyNameUrl));
  const circuit = checkCircuit({
    aliveCount: alive.length,
    droppedCount: dropped.length,
    keptCount: kept.length,
  });

  log('\n--- 6. 结果 ---');
  log(`  清单：${sources.length} → ${kept.length}（移出 ${dropped.length}，自动转正 ${promotions.length}）`);
  log(`  观察池：${oldPool.length} → ${keptPool.length}（新进 ${freshOk.length}，清理 ${pruned}，淘汰 ${evicted.length}）`);

  if (circuit) {
    log(`\n✗ 熔断：${circuit}；中止写入，保留原清单`);
    process.exit(1);
  }

  const shapeError = selfCheckSources(kept);
  if (shapeError) {
    log(`\n✗ ${shapeError}，中止写入`);
    process.exit(1);
  }

  // 流水账：state.added / dropped 按 URL 合并，同 URL 只留最新一条。
  if (dropped.length) {
    state.dropped = mergeByUrl(state.dropped,
      dropped.map((d) => ({ name: d.name, url: d.url, droppedAt: day, reason: d.reason, failDays: d.failDays })));
  }
  if (promotions.length) {
    state.added = mergeByUrl(state.added,
      promotions.map((p) => ({ name: p.name, url: p.url, from: p.from, hits: p.hits, addedAt: day })));
  }

  // 只保留仍在清单里的 fail 记录，避免 state.json 无限增长。
  const keptKeys = new Set(kept.map((s) => normalize(s.url)));
  for (const k of Object.keys(state.fails)) if (!keptKeys.has(k)) delete state.fails[k];

  // 周报要覆盖整周：周中由轻量模式移出的源也列出来。算完再更新 lastFullRunAt。
  const sinceDropped = droppedSince(state.dropped, prevFullRunAt);
  state.lastFullRunAt = day;

  const reportText = buildReport({
    day, sources, kept, alive, dead, dropped, keptDead, geoBlocked,
    promotions, skippedPromotions, pool: keptPool, upReport, pruned, evicted,
    sinceDropped, prevFullRunAt,
  });

  if (DRY) {
    log('\n--- 报告预览（dry-run 只打印，不写任何文件）---');
    log(reportText);
    log('（dry-run，未写任何文件）');
    return;
  }

  try {
    writeAndVerify({ sources: SOURCES, state: STATE, pool: CANDIDATES, report: REPORT },
      kept, state, keptPool, reportText);
  } catch (e) {
    log(`\n✗ ${e.message}`);
    process.exit(1);
  }

  log('\n✓ 已写入 sources.json / state.json / candidates.json / report.md');
}

/**
 * 轻量模式的收尾：熔断 + 字段自检 + 写 sources.json（仅当有移出）与 state.json。
 * 不读不写 candidates.json、不写 report.md；无变化时一个文件都不写。
 */
function finishProbeOnly({ sources, state, day, alive, dropped, keptBase, stateBefore }) {
  log('\n--- 轻量模式结果 ---');
  log(`  清单：${sources.length} → ${keptBase.length}（移出 ${dropped.length}）`);
  log('  观察池 / 上游候选 / report.md：本模式不触碰');

  // 熔断与字段自检在轻量模式下同样必须生效，否则一次网络故障就能把清单清空。
  const circuit = checkCircuit({
    aliveCount: alive.length,
    droppedCount: dropped.length,
    keptCount: keptBase.length,
  });
  if (circuit) {
    log(`\n✗ 熔断：${circuit}；中止写入，保留原清单`);
    process.exit(1);
  }

  const shapeError = selfCheckSources(keptBase);
  if (shapeError) {
    log(`\n✗ ${shapeError}，中止写入`);
    process.exit(1);
  }

  if (dropped.length) {
    state.dropped = mergeByUrl(state.dropped,
      dropped.map((d) => ({ name: d.name, url: d.url, droppedAt: day, reason: d.reason, failDays: d.failDays })));
  }

  // 只保留仍在清单里的 fail 记录（与完整模式一致）。
  const keptKeys = new Set(keptBase.map((s) => normalize(s.url)));
  for (const k of Object.keys(state.fails)) if (!keptKeys.has(k)) delete state.fails[k];

  const sourcesChanged = dropped.length > 0;
  const stateChanged = JSON.stringify(state) !== stateBefore;

  if (DRY) {
    log(`\n（dry-run）${sourcesChanged || stateChanged
      ? '本轮有变化，正式跑会写入 sources.json / state.json'
      : '本轮无变化，正式跑不会写任何文件'}`);
    return;
  }

  if (!sourcesChanged && !stateChanged) {
    log('\n✓ 无变化，未写任何文件');
    return;
  }

  try {
    writeProbeOnly({ sources: SOURCES, state: STATE },
      { kept: keptBase, state, writeSources: sourcesChanged });
  } catch (e) {
    log(`\n✗ ${e.message}`);
    process.exit(1);
  }

  log(`\n✓ 已写入 ${sourcesChanged ? 'sources.json / ' : ''}state.json（未触碰 candidates.json 与 report.md）`);
}

function buildReport({ day, sources, kept, alive, dead, dropped, keptDead, geoBlocked,
  promotions, skippedPromotions, pool, upReport, pruned, evicted,
  sinceDropped = [], prevFullRunAt = '' }) {
  const heldSameLib = pool.filter((e) => e.hold && e.hold.kind === 'sameLib');
  const heldLowHits = pool.filter((e) => e.hold && e.hold.kind === 'lowHits');
  const observing = pool.filter((e) => !e.hold);

  const lines = [
    `# 点播源清单维护报告 · ${day}（每周完整维护）`,
    '',
    `- 清单：${sources.length} → **${kept.length}**（本次移出 ${dropped.length}，自动转正 ${promotions.length}）`,
    `- 可用 ${alive.length} / 本次失败 ${dead.length}`,
    `- 上次完整维护：${prevFullRunAt || '（无记录，本轮为首次）'}`,
    `- 观察池：**${pool.length}** 个（正常观察 ${observing.length}，挂起 ${heldSameLib.length + heldLowHits.length}）`
      + (pruned ? `（清理 ${pruned} 个）` : '') + (evicted.length ? `（上限淘汰 ${evicted.length} 个）` : ''),
    '',
  ];

  if (sinceDropped.length) {
    lines.push(
      `## 自上次完整维护以来移出${prevFullRunAt ? `（${prevFullRunAt} 之后）` : '（首次切换，列出历史全部）'}`,
      '',
      '周中由每日轻量测活移出的源也记在这里，不会漏掉。',
      '',
      '| 源 | 移出日期 | 连续失败 | 原因 |',
      '|---|---|---|---|'
    );
    for (const d of sinceDropped) lines.push(`| ${d.name} | ${d.droppedAt} | ${d.failDays} 天 | ${d.reason} |`);
    lines.push('');
  }
  if (keptDead.length) {
    lines.push('## 保留观察（未达 3 天）', '', '| 源 | 连续失败 | 原因 |', '|---|---|---|');
    for (const d of keptDead) lines.push(`| ${d.name} | ${d.failDays} 天 | ${d.reason} |`);
    lines.push('');
  }
  if (geoBlocked.length) {
    lines.push(
      '## 被源站拒绝（不计入失败，原样保留）',
      '',
      'GitHub runner 在美国，部分采集站对境外 IP 返回 401/403/429。',
      '这类源在你的网络下通常正常，所以不累计失败天数、不移出清单。',
      '',
      '| 源 | 响应 |',
      '|---|---|'
    );
    for (const g of geoBlocked) lines.push(`| ${g.name} | ${g.reason} |`);
    lines.push('');
  }
  if (promotions.length) {
    lines.push('## 本次自动转正', '', '| 源 | 来源上游 | 搜到 | 观察天数 |', '|---|---|---|---|');
    for (const p of promotions) lines.push(`| ${p.name} | ${p.from} | ${p.hits} 条 | ${p.okDays} 天 |`);
    lines.push('');
  }

  // 挂起条目只给计数与名单，不逐条列 URL，避免每天刷屏。
  const capSkipped = skippedPromotions.filter((s) => {
    return !heldSameLib.concat(heldLowHits).some((e) => normalize(e.url) === normalize(s.e.url));
  });
  if (heldSameLib.length || heldLowHits.length || capSkipped.length) {
    lines.push('## 本轮挂起', '');
    if (heldSameLib.length) {
      lines.push(`- 同库挂起 ${heldSameLib.length} 个：${heldSameLib.map((e) => e.name).join('、')}`);
    }
    if (heldLowHits.length) {
      lines.push(`- 命中不足挂起 ${heldLowHits.length} 个：${heldLowHits.map((e) => e.name).join('、')}`);
    }
    if (capSkipped.length) {
      lines.push(`- 观察期满但未转正 ${capSkipped.length} 个：${capSkipped.map((s) => s.e.name).join('、')}`);
    }
    lines.push('', `挂起条目每 ${HOLD_REPROBE_DAYS} 天复测一次；同库的参照源被移出清单后会自动解除。`, '');
  }

  lines.push('## 观察池现状', '');
  if (observing.length === 0) {
    lines.push('（无正常观察中的条目）', '');
  } else {
    lines.push('| 源 | 地址 | okDays | hits | 首次发现 |', '|---|---|---|---|---|');
    for (const e of observing) {
      lines.push(`| ${e.name} | ${e.url} | ${e.okDays} 天 | ${e.hits} | ${e.firstSeenAt || '-'} |`);
    }
    lines.push('');
  }

  lines.push('## 上游', '', '| 上游 | 状态 | 原始 | 接受 |', '|---|---|---|---|');
  for (const r of upReport) {
    lines.push(`| ${r.upstream} | ${r.ok ? '正常' : `失败：${r.error}`} | ${r.raw} | ${r.accepted} |`);
  }
  lines.push('');
  return lines.join('\n');
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main().catch((e) => {
    console.error('✗ 未捕获错误：', e);
    process.exit(1);
  });
}