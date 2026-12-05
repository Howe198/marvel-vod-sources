/* 点播源清单维护：测活 → 剔除失效 → 观察候选 → 自动转正 → 写回 sources.json
 *
 * 每天由 GitHub Actions 定时跑（见 .github/workflows/update.yml）。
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
 * 用法：
 *   node scripts/update.mjs            正常跑（定时任务用）
 *   node scripts/update.mjs --dry-run  只报告，不写文件
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probe, mapLimit, normalize, jaccard } from '../lib/probe.mjs';
import { collectCandidates } from '../lib/upstreams.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');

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

const CONCURRENCY = 3;          // 与 App 导入时的限并发一致
const PROBE_WORD = '测试';      // 与 App 检测用的词一致
const SAME_LIB_WORD = '三体';   // 同库比对用的词（片名辨识度高）
const SAME_LIB_JACCARD = 0.6;
const FAIL_DAYS_TO_DROP = 3;    // 连续失败多少天才移出清单
const PRUNE_DAYS = 14;          // 观察池里连续失效多少天就清理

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

/* ---------- 观察池：纯函数（便于自测用假数据钉边界） ---------- */

/**
 * 用本轮探测结果更新一条观察池记录。
 * · ok 且 hits ≥ MIN_HITS：okDays + 1（同一天不重复加）、更新 lastOkAt
 * · 失败：okDays 归零、记录 firstFailedAt
 * · ok 但 hits 不足：保持 okDays 不增（也不是失败）
 */
export function observeEntry(entry, res, day) {
  const next = { ...entry };
  next.hits = res.hits || 0;
  if (res.status === 'ok' && next.hits >= MIN_HITS) {
    if (next.lastOkAt !== day) next.okDays = (next.okDays || 0) + 1;
    next.lastOkAt = day;
    delete next.firstFailedAt;
  } else if (res.status !== 'ok') {
    next.okDays = 0;
    next.firstFailedAt = next.firstFailedAt || day;
  } else {
    next.okDays = next.okDays || 0;
    delete next.firstFailedAt;
  }
  return next;
}

/** 观察期满且命中数达标的候选，按观察天数、命中数排序。 */
export function eligibleForPromotion(pool) {
  return pool
    .filter((e) => (e.okDays || 0) >= OBSERVE_DAYS && (e.hits || 0) >= MIN_HITS)
    .sort((a, b) => (b.okDays - a.okDays) || (b.hits - a.hits)
      || String(a.firstSeenAt || '').localeCompare(String(b.firstSeenAt || '')));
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

/* ---------- 主流程 ---------- */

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
  const oldPool = readJson(CANDIDATES, []);
  const day = today();

  log(`== 清单维护 ${day}${DRY ? '（dry-run）' : ''} ==`);
  log(`现有源 ${sources.length} 个\n`);

  // ---------- 1. 测活 ----------
  log('--- 1. 测活（App 同口径）---');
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

    // HTTP 401/403/429 = 源站主动拒绝这个 IP，不是源坏了。
    // GitHub runner 在美国，部分采集站对境外 IP 返回 403，而家宽/手机网络正常。
    // 实测：百度云资源在本机 hits=6，在 runner 上 HTTP 403。
    // 这类源若按「失败」累计 3 天会被误删，而它在手机上一直是好的。
    if (p.status === 'unreachable' && /^HTTP (401|403|429)\b/.test(p.reason)) {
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

  for (const p of probed) {
    const tag = p.status === 'ok' ? '可用  ' : p.status === 'invalid' ? '格式不对' : '连不上';
    const extra = p.status === 'ok' ? (p.hits > 0 ? `搜到 ${p.hits} 条` : '搜不到内容') : p.reason;
    log(`  ${tag}  ${String(p.ms).padStart(5)}ms  ${p.name}  ${extra}`);
  }

  const dropped = dead.filter((d) => d.failDays >= FAIL_DAYS_TO_DROP);
  const keptDead = dead.filter((d) => d.failDays < FAIL_DAYS_TO_DROP);

  log(`\n可用 ${alive.length} / 本次失败 ${dead.length}`);
  log(`  其中达到 ${FAIL_DAYS_TO_DROP} 天、移出清单：${dropped.length} 个`);
  log(`  未达阈值、保留观察：${keptDead.length} 个`);
  if (geoBlocked.length) {
    log(`  被源站拒绝（403/429 等，疑似 runner IP 被限，不计入失败）：${geoBlocked.length} 个`);
    for (const g of geoBlocked) log(`    ${g.name}  ${g.reason}`);
  }

  // ---------- 2. 取上游候选 + 护栏 ----------
  log('\n--- 2. 补充候选（带护栏）---');
  const { candidates, report: upReport } = await collectCandidates();
  for (const r of upReport) {
    log(`  上游 ${r.upstream}: ${r.ok ? `原始 ${r.raw} → 接受 ${r.accepted}` : `失败（${r.error}）`}`);
  }

  // 保留原清单顺序（失败的源也留在原位，不因为「保留观察」被挪到末尾）。
  const keptKeys0 = new Set(alive.map((s) => normalize(s.url))
    .concat(keptDead.map((s) => normalize(s.url)))
    .concat(geoBlocked.map((s) => normalize(s.url))));
  const keptBase = sources.filter((s) => keptKeys0.has(normalize(s.url))).map(onlyNameUrl);
  if (keptBase.length === 0) {
    log('\n✗ 探测后无源存活，中止写入（保留原清单）');
    process.exit(1);
  }

  // 自动模式也一样要过护栏：同 URL、同域名、同库、拉黑、刚被移出的都不进池。
  const liveHosts = new Set(keptBase.map((s) => hostOf(s.url)).filter(Boolean));
  const droppedHosts = new Set(dropped.map((d) => hostOf(d.url)).filter(Boolean));
  const existingKeys = new Set(keptBase.map((s) => normalize(s.url)));
  const droppedKeys = new Set(dropped.map((d) => normalize(d.url)));
  const blockedKeys = new Set(state.blocked.map((b) => normalize(b.url)));
  const blockedHosts = new Set(state.blocked.map((b) => hostOf(b.url)).filter(Boolean));

  const poolExisting = oldPool.map((e) => ({ firstSeenAt: day, ...e }));
  const poolNew = [];
  const poolKeys = new Set(poolExisting.map((e) => normalize(e.url)));
  const fresh = [];
  let sameHostSkipped = 0;
  let blockedSkipped = 0;
  for (const c of candidates) {
    const k = normalize(c.url);
    const h = hostOf(c.url);
    if (existingKeys.has(k) || droppedKeys.has(k) || poolKeys.has(k)) continue;
    if (blockedKeys.has(k) || (h && blockedHosts.has(h))) { blockedSkipped++; continue; }
    if (h && (liveHosts.has(h) || droppedHosts.has(h))) { sameHostSkipped++; continue; }
    fresh.push(c);
  }
  log(`  去重后候选 ${candidates.length} 个，其中清单/观察池里没有的 ${fresh.length} 个`
    + (sameHostSkipped ? `（另有 ${sameHostSkipped} 个因同域名不同路径被跳过）` : '')
    + (blockedSkipped ? `（另有 ${blockedSkipped} 个已被人工拉黑）` : ''));

  // 新候选必须先通过 App 同口径探测且 hits > 0，才进观察池。
  const freshTested = await mapLimit(fresh, CONCURRENCY, async (c) => ({
    ...c,
    ...(await probe(c.url, PROBE_WORD)),
  }));
  const freshOk = freshTested.filter((c) => c.status === 'ok' && c.hits > 0);
  const freshBlocked = freshTested.filter((c) => c.status === 'unreachable' && /^HTTP (401|403|429)\b/.test(c.reason));
  log(`  通过探测且搜得到内容：${freshOk.length} 个`);
  if (freshBlocked.length) {
    log(`  另有 ${freshBlocked.length} 个候选被源站拒绝（403/429），无法在 runner 上判定，跳过：`
      + freshBlocked.map((b) => b.name || b.url).join('、'));
  }

  for (const c of freshOk) {
    poolNew.push({
      name: c.name || new URL(c.url).hostname,
      url: c.url,
      from: c.from,
      firstSeenAt: day,
      lastOkAt: day,
      okDays: c.hits >= MIN_HITS ? 1 : 0,
      hits: c.hits,
    });
    poolKeys.add(normalize(c.url));
  }

  // ---------- 3. 观察池本轮复测 ----------
  // 只复测「上一轮就在池里」的候选；今天新进的候选刚探测过，不重复打源站。
  log('\n--- 3. 观察池复测 ---');
  const poolProbed = await mapLimit(poolExisting, CONCURRENCY, async (e) => ({
    entry: e,
    res: await probe(e.url, PROBE_WORD),
  }));
  let poolOut = poolProbed.map(({ entry, res }) => observeEntry(entry, res, day))
    .concat(poolNew.map((e) => observeEntry(e, { status: 'ok', hits: e.hits }, day)));
  for (const p of poolProbed) {
    const e = p.entry;
    const r = p.res;
    const tag = r.status === 'ok' ? (r.hits >= MIN_HITS ? '达标' : '命中不足') : '失败';
    log(`  ${tag.padEnd(4)} okDays=${String(e.okDays || 0).padStart(2)} hits=${String(r.hits || 0).padStart(2)} ${e.name}`
      + (r.status === 'ok' ? '' : `（${r.reason}）`));
  }

  // 已在清单里的候选（例如被人工合并）从观察池移除，避免重复。
  poolOut = poolOut.filter((e) => !existingKeys.has(normalize(e.url)));

  // ---------- 4. 自动转正 ----------
  log('\n--- 4. 自动转正 ---');
  const eligible = eligibleForPromotion(poolOut);
  const room = Math.max(0, MAX_TOTAL - keptBase.length);
  const cap = Math.min(MAX_ADD_PER_RUN, room);
  const promotions = [];
  const skippedPromotions = [];

  if (eligible.length && cap > 0) {
    // 同库判断要用现有清单的片名指纹；只在确实有候选可转正时才去探测。
    const keptFp = (await mapLimit(keptBase, CONCURRENCY, async (s) => ({
      url: s.url,
      name: s.name,
      titles: (await probe(s.url, SAME_LIB_WORD)).titles,
    }))).filter((f) => f.titles.length > 0);

    const keptKeys2 = new Set(keptBase.map((s) => normalize(s.url)));
    const keptHosts2 = new Set(keptBase.map((s) => hostOf(s.url)).filter(Boolean));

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
          continue;
        }
        keptFp.push({ url: e.url, name: e.name, titles });
      }

      promotions.push({ ...e, titles });
      keptKeys2.add(key);
      if (host) keptHosts2.add(host);
      log(`  ✓ 转正 ${e.name}（${e.from}，hits=${e.hits}，观察 ${e.okDays} 天）`);
    }
    for (const s of skippedPromotions) log(`  跳过 ${s.e.name}：${s.why}`);
  } else if (eligible.length && cap <= 0) {
    log(`  已有 ${keptBase.length} 个，达到总量上限 ${MAX_TOTAL}，本次不再新增`);
  } else {
    log('  没有观察期满的候选');
  }

  const promotedKeys = new Set(promotions.map((p) => normalize(p.url)));
  poolOut = poolOut.filter((e) => !promotedKeys.has(normalize(e.url)));

  // ---------- 5. 清理观察池 ----------
  const dayMs = Date.parse(day);
  const keptPool = [];
  let pruned = 0;
  for (const e of poolOut) {
    const failed = e.okDays === 0 && e.firstFailedAt;
    const age = failed ? Math.round((dayMs - Date.parse(e.firstFailedAt)) / 86400000) : 0;
    if (failed && age >= PRUNE_DAYS) {
      pruned++;
      log(`  清理观察池 ${e.name}（已失效 ${age} 天）`);
      continue;
    }
    keptPool.push({
      name: e.name,
      url: e.url,
      from: e.from,
      firstSeenAt: e.firstSeenAt,
      lastOkAt: e.lastOkAt,
      okDays: e.okDays || 0,
      hits: e.hits || 0,
      ...(e.firstFailedAt ? { firstFailedAt: e.firstFailedAt } : {}),
    });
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
  log(`  观察池：${oldPool.length} → ${keptPool.length}（新进 ${freshOk.length}，清理 ${pruned}）`);

  if (circuit) {
    log(`\n✗ 熔断：${circuit}；中止写入，保留原清单`);
    process.exit(1);
  }

  // 写盘前自检：清单里只允许 name + url。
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

  const reportText = buildReport({
    day, sources, kept, alive, dead, dropped, keptDead, geoBlocked,
    promotions, skippedPromotions, pool: keptPool, upReport, pruned,
  });

  if (DRY) {
    log('\n（dry-run，未写任何文件）');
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

function buildReport({ day, sources, kept, alive, dead, dropped, keptDead, geoBlocked,
  promotions, skippedPromotions, pool, upReport, pruned }) {
  const lines = [
    `# 点播源清单维护报告 · ${day}`,
    '',
    `- 清单：${sources.length} → **${kept.length}**（移出 ${dropped.length}，自动转正 ${promotions.length}）`,
    `- 可用 ${alive.length} / 本次失败 ${dead.length}`,
    `- 观察池：**${pool.length}** 个${pruned ? `（清理 ${pruned} 个）` : ''}`,
    '',
  ];

  if (dropped.length) {
    lines.push('## 本次移出', '', '| 源 | 连续失败 | 原因 |', '|---|---|---|');
    for (const d of dropped) lines.push(`| ${d.name} | ${d.failDays} 天 | ${d.reason} |`);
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
  if (skippedPromotions.length) {
    lines.push('## 观察期满但本轮跳过', '', '| 源 | 原因 |', '|---|---|');
    for (const s of skippedPromotions) lines.push(`| ${s.e.name} | ${s.why} |`);
    lines.push('');
  }

  lines.push('## 观察池现状', '');
  if (pool.length === 0) {
    lines.push('（空）', '');
  } else {
    lines.push('| 源 | okDays | hits | 首次发现 |', '|---|---|---|---|');
    for (const e of pool) {
      lines.push(`| ${e.name} | ${e.okDays} 天 | ${e.hits} | ${e.firstSeenAt || '-'} |`);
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