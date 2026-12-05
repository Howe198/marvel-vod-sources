/* 点播源清单维护：测活 → 剔除失效 → 补充候选 → 写回 sources.json
 *
 * 每天由 GitHub Actions 定时跑（见 .github/workflows/update.yml）。
 *
 * 【三条硬规则】
 *  1. 探测口径与 App 的 VodClient.check() 完全一致（见 lib/probe.mjs）。
 *     App 判 ok 的源这里也必须判 ok，否则清单会比 App 里的实际情况更悲观。
 *  2. 连续 3 天失败才移出清单，不是「连续 3 次」。单次网络抖动不该杀源。
 *  3. 任何环节失败都不得产出空清单：探测全部失败时保留原清单不动。
 *
 * 【补充候选的护栏】（用户确认接受）
 *  · 只从 UPSTREAMS 里固定的 2 个上游取候选，来源不由脚本自由发挥
 *  · 候选必须通过 App 同口径探测，且 hits > 0（「接口活着但搜不到」不要）
 *  · 与现有清单同库（Jaccard ≥ 0.6）的候选一律丢弃
 *  · 每次最多新增 MAX_ADD 个
 *  · 新增的源先进 candidates.json（待审核），不直接进 sources.json
 *
 * 用法：
 *   node scripts/update.mjs            正常跑（定时任务用）
 *   node scripts/update.mjs --dry-run  只报告，不写文件
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, mapLimit, normalize, jaccard } from '../lib/probe.mjs';
import { collectCandidates } from '../lib/upstreams.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');

const SOURCES = path.join(ROOT, 'sources.json');
const STATE = path.join(ROOT, 'state.json');
const CANDIDATES = path.join(ROOT, 'candidates.json');
const REPORT = path.join(ROOT, 'report.md');

const CONCURRENCY = 3;      // 与 App 导入时的限并发一致
const PROBE_WORD = '测试';   // 与 App 检测用的词一致
const SAME_LIB_WORD = '三体'; // 同库比对用的词（片名辨识度高）
const FAIL_DAYS_TO_DROP = 3; // 连续失败多少天才移出清单
const MAX_ADD = 5;           // 每次最多新增几个候选
const SAME_LIB_JACCARD = 0.6;

const log = (...a) => console.log(...a);
const today = () => new Date().toISOString().slice(0, 10);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const sources = readJson(SOURCES, null);
  if (!Array.isArray(sources) || sources.length === 0) {
    log('✗ sources.json 读不到或为空，中止（不产出空清单）');
    process.exit(1);
  }
  const state = readJson(STATE, { fails: {}, dropped: [], added: [] });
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

  // ---------- 2. 补充候选 ----------
  log('\n--- 2. 补充候选（带护栏）---');
  const { candidates, report: upReport } = await collectCandidates();
  for (const r of upReport) {
    log(`  上游 ${r.upstream}: ${r.ok ? `原始 ${r.raw} → 接受 ${r.accepted}` : `失败（${r.error}）`}`);
  }

  // host 级去重：同一站的不同路径写法（/provide/vod vs /api.php/provide/vod）
  // 归一化按 App 规则只处理 scheme/host/端口/尾斜杠，path 保持原样，
  // 所以这两种写法会被当成两个不同源。这里用 host 兜一层，避免把同一个站加两遍。
  const hostOf = (u) => {
    try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
  };
  const liveHosts = new Set(sources.map((s) => hostOf(s.url)).filter(Boolean));
  const droppedHosts = new Set(dropped.map((d) => hostOf(d.url)).filter(Boolean));

  const existingKeys = new Set(sources.map((s) => normalize(s.url)));
  const droppedKeys = new Set(dropped.map((d) => normalize(d.url)));
  // 人工拒绝过的候选永不再进待审核区（由 scripts/promote.mjs --reject 写入）
  const blockedKeys = new Set((state.blocked || []).map((b) => normalize(b.url)));
  const blockedHosts = new Set((state.blocked || []).map((b) => hostOf(b.url)).filter(Boolean));
  // 刚被移出的源不再立刻加回来，避免「删了又加」来回抖
  const fresh = [];
  let sameHostSkipped = 0;
  let blockedSkipped = 0;
  for (const c of candidates) {
    const k = normalize(c.url);
    const h = hostOf(c.url);
    if (existingKeys.has(k) || droppedKeys.has(k)) continue;
    if (blockedKeys.has(k) || (h && blockedHosts.has(h))) { blockedSkipped++; continue; }
    if (h && (liveHosts.has(h) || droppedHosts.has(h))) { sameHostSkipped++; continue; }
    fresh.push(c);
  }
  log(`  去重后候选 ${candidates.length} 个，其中清单里没有的 ${fresh.length} 个`
    + (sameHostSkipped ? `（另有 ${sameHostSkipped} 个因同域名不同路径被跳过）` : '')
    + (blockedSkipped ? `（另有 ${blockedSkipped} 个已被人工拉黑）` : ''));

  let pool = fresh;
  if (pool.length > 0) {
    const tested = await mapLimit(pool, CONCURRENCY, async (c) => ({ ...c, ...(await probe(c.url, PROBE_WORD)) }));
    pool = tested.filter((c) => c.status === 'ok' && c.hits > 0);
    // 被源站拒绝的候选也记一笔：它在 runner 上测不出来，不代表在你的网络上不可用。
    const blocked = tested.filter((c) => c.status === 'unreachable' && /^HTTP (401|403|429)\b/.test(c.reason));
    log(`  通过探测且搜得到内容：${pool.length} 个`);
    if (blocked.length) {
      log(`  另有 ${blocked.length} 个候选被源站拒绝（403/429），无法在 runner 上判定，跳过：`
        + blocked.map((b) => b.name || b.url).join('、'));
    }
  }

  // 同库去重：先取现有清单的片名指纹
  let added = [];
  if (pool.length > 0) {
    const fingerprint = async (list, word) =>
      mapLimit(list, CONCURRENCY, async (s) => ({ url: s.url, titles: (await probe(s.url, word)).titles }));

    const liveFingerprints = (await fingerprint(alive, SAME_LIB_WORD)).filter((f) => f.titles.length > 0);
    const poolFingerprints = await fingerprint(pool, SAME_LIB_WORD);

    for (let i = 0; i < pool.length && added.length < MAX_ADD; i++) {
      const c = pool[i];
      const fp = poolFingerprints[i];
      let sameAs = '';

      if (fp.titles.length > 0) {
        for (const lf of liveFingerprints) {
          const j = jaccard(fp.titles, lf.titles);
          if (j >= SAME_LIB_JACCARD) {
            const hit = alive.find((a) => a.url === lf.url);
            sameAs = `${hit ? hit.name : lf.url}（Jaccard ${j.toFixed(2)}）`;
            break;
          }
        }
      }
      if (sameAs) {
        log(`  跳过 ${c.name}：与 ${sameAs} 同库`);
        continue;
      }
      const h = hostOf(c.url);
      if (h && liveHosts.has(h)) {
        log(`  跳过 ${c.name}：域名 ${h} 已在清单里`);
        continue;
      }
      added.push({ name: c.name || new URL(c.url).hostname, url: c.url, from: c.from, hits: c.hits });
      if (h) liveHosts.add(h);
      // 新增的也参与后续同库判断，避免一次加进两个同库源
      if (fp.titles.length > 0) liveFingerprints.push({ url: c.url, titles: fp.titles });
      log(`  ✓ 候选 ${c.name}（${c.from}，搜到 ${c.hits} 条）`);
    }
  }

  log(`  本次新增候选 ${added.length} 个（上限 ${MAX_ADD}）`);

  // ---------- 3. 写回 ----------
  // 只写 name + url：探测结果（status/hits/ms/titles）不能进清单。
  // App 的解析器会忽略多余字段，但片名列表会让清单从 1.6KB 涨到 8.8KB，
  // 且每天随搜索结果变化 —— 导入时产生无意义的数据。
  const onlyNameUrl = (s) => ({ name: s.name, url: s.url });
  // geoBlocked 的源原样保留：runner 的 IP 被拒不代表它在手机上不可用。
  const kept = alive.map(onlyNameUrl)
    .concat(keptDead.map(onlyNameUrl))
    .concat(geoBlocked.map(onlyNameUrl));
  if (kept.length === 0) {
    log('\n✗ 探测后无源存活，中止写入（保留原清单）');
    process.exit(1);
  }

  const oldCandidates = readJson(CANDIDATES, []);
  const candKeys = new Set(oldCandidates.map((c) => normalize(c.url)));
  const mergedCandidates = oldCandidates.concat(added.filter((a) => !candKeys.has(normalize(a.url))));

  // state.added / state.dropped 是「流水账」，每天 append 一次。
  // 同一个源被移出后又恢复、恢复后又被移出，会在这里留下好几条同名记录；
  // 候选每天重新出现在待审核区（update 只按 URL 去重 candidates，不看 added），
  // 同样会让 added 里的同一条源越堆越多。统一按 URL 合并，同 URL 只留最新一条。
  const mergeByUrl = (list, items) => {
    const out = (list || []).slice();
    for (const it of items) {
      const k = normalize(it.url);
      const i = out.findIndex((x) => normalize(x.url) === k);
      if (i >= 0) out[i] = it;
      else out.push(it);
    }
    return out;
  };

  if (dropped.length) {
    state.dropped = mergeByUrl(state.dropped,
      dropped.map((d) => ({ name: d.name, url: d.url, droppedAt: day, reason: d.reason, failDays: d.failDays })));
  }
  if (added.length) {
    state.added = mergeByUrl(state.added, added.map((a) => ({ ...a, addedAt: day })));
  }

  // 只保留仍在清单里的 fail 记录，避免 state.json 无限增长
  const keptKeys = new Set(kept.map((s) => normalize(s.url)));
  for (const k of Object.keys(state.fails)) if (!keptKeys.has(k)) delete state.fails[k];

  log(`\n--- 3. 结果 ---`);
  log(`  清单：${sources.length} → ${kept.length}（移出 ${dropped.length}）`);
  log(`  待审核候选：${oldCandidates.length} → ${mergedCandidates.length}`);

  if (DRY) {
    log('\n（dry-run，未写任何文件）');
    return;
  }

  // 写盘前自检：清单里只允许 name + url。多余字段说明探测结果漏进来了。
  for (const s of kept) {
    const extra = Object.keys(s).filter((k) => k !== 'name' && k !== 'url');
    if (extra.length) {
      log(`\n✗ 清单条目 ${s.name} 含多余字段 ${extra.join(',')}，中止写入`);
      process.exit(1);
    }
  }

  fs.writeFileSync(SOURCES, JSON.stringify(kept, null, 2) + '\n', 'utf8');
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.writeFileSync(CANDIDATES, JSON.stringify(mergedCandidates, null, 2) + '\n', 'utf8');

  const lines = [
    `# 点播源清单维护报告 · ${day}`,
    '',
    `- 清单：${sources.length} → **${kept.length}**（移出 ${dropped.length}）`,
    `- 可用 ${alive.length} / 本次失败 ${dead.length}`,
    `- 待审核候选：${mergedCandidates.length} 个`,
    '',
  ];
  if (dropped.length) {
    lines.push('## 移出清单', '', '| 源 | 连续失败 | 原因 |', '|---|---|---|');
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
  if (added.length) {
    lines.push('## 新增待审核候选', '', '| 源 | 来源上游 | 搜到 |', '|---|---|---|');
    for (const a of added) lines.push(`| ${a.name} | ${a.from} | ${a.hits} 条 |`);
    lines.push('');
  }
  lines.push('## 上游', '', '| 上游 | 状态 | 原始 | 接受 |', '|---|---|---|---|');
  for (const r of upReport) lines.push(`| ${r.upstream} | ${r.ok ? '正常' : `失败：${r.error}`} | ${r.raw} | ${r.accepted} |`);
  lines.push('');

  fs.writeFileSync(REPORT, lines.join('\n'), 'utf8');
  log('\n✓ 已写入 sources.json / state.json / candidates.json / report.md');
}

main().catch((e) => {
  console.error('✗ 未捕获错误：', e);
  process.exit(1);
});
