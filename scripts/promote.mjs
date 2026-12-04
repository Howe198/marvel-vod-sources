/* 候选审核：把 candidates.json 里通过人工确认的源合并进 sources.json。
 *
 * A+C 方案的「C」这一环。update.mjs 只负责把候选放进待审核区，
 * 合并必须由人确认后执行 —— 这个脚本就是那个动作。
 *
 * 用法：
 *   node scripts/promote.mjs --list              列出待审核候选（带当前可用性）
 *   node scripts/promote.mjs --all               合并全部（先重新探测，失效的跳过）
 *   node scripts/promote.mjs <序号> [<序号>...]   合并指定序号
 *   node scripts/promote.mjs --reject <序号>...   拒绝并拉黑，永不再作为候选
 *   node scripts/promote.mjs --prune             清理失效超过 N 天的候选
 *
 * 【合并前必做】
 *   · 重新探测：候选进待审核区后可能已经死了，不能凭当时的 hits 合并
 *   · 同域名 / 同库检查：与正式清单重复的一律跳过
 *
 * 【拉黑】
 *   被拒绝的候选写进 state.json 的 blocked，update.mjs 不再把它放进待审核区。
 *   不拉黑的话，它每天都会重新出现在候选里。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, mapLimit, normalize, jaccard } from '../lib/probe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = path.join(ROOT, 'sources.json');
const STATE = path.join(ROOT, 'state.json');
const CANDIDATES = path.join(ROOT, 'candidates.json');

const CONCURRENCY = 3;
const PROBE_WORD = '测试';
const SAME_LIB_WORD = '三体';
const SAME_LIB_JACCARD = 0.6;
const PRUNE_DAYS = 14; // 候选失效超过这么多天就清掉

const args = process.argv.slice(2);
const log = (...a) => console.log(...a);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const hostOf = (u) => {
  try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
};

function parseArgs() {
  const out = { mode: '', picks: [], reject: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--list') out.mode = 'list';
    else if (a === '--all') out.mode = 'all';
    else if (a === '--prune') out.mode = 'prune';
    else if (a === '--reject') {
      out.mode = 'reject';
      while (args[i + 1] && !args[i + 1].startsWith('--')) out.reject.push(Number(args[++i]));
    } else if (!a.startsWith('--') && out.mode === '') {
      out.mode = 'pick';
      out.picks.push(Number(a));
    }
  }
  return out;
}

async function main() {
  const { mode, picks, reject } = parseArgs();
  if (!mode) {
    log('用法见文件头注释。常用：--list / --all / <序号> / --reject <序号> / --prune');
    process.exit(1);
  }

  const sources = readJson(SOURCES, []);
  const state = readJson(STATE, { fails: {}, dropped: [], added: [], blocked: [] });
  const candidates = readJson(CANDIDATES, []);
  state.blocked = state.blocked || [];

  if (candidates.length === 0 && mode !== 'prune') {
    log('待审核区是空的，没有可处理的候选。');
    return;
  }

  // ---------- 重新探测全部候选 ----------
  const probed = await mapLimit(candidates, CONCURRENCY, async (c) => ({
    ...c,
    now: await probe(c.url, PROBE_WORD),
  }));

  // ---------- --list ----------
  if (mode === 'list') {
    log(`待审核候选 ${candidates.length} 个：\n`);
    probed.forEach((c, i) => {
      const r = c.now;
      const tag = r.status === 'ok' ? (r.hits > 0 ? '可用    ' : '搜不到  ') : r.status === 'invalid' ? '格式不对' : '连不上  ';
      log(`  [${String(i + 1).padStart(2)}] ${tag} hits=${String(r.hits).padStart(2)}  ${c.name}`);
      log(`        ${c.url}`);
      log(`        来源 ${c.from}${r.reason ? ` | ${r.reason}` : ''}`);
    });
    log('\n合并：node scripts/promote.mjs <序号>...   全部：--all   拒绝：--reject <序号>...');
    return;
  }

  // ---------- --reject ----------
  if (mode === 'reject') {
    const picked = reject.map((n) => probed[n - 1]).filter(Boolean);
    if (!picked.length) {
      log('没有有效序号。用 --list 看序号。');
      process.exit(1);
    }
    for (const c of picked) {
      if (!state.blocked.some((b) => normalize(b.url) === normalize(c.url))) {
        state.blocked.push({ name: c.name, url: c.url, blockedAt: new Date().toISOString().slice(0, 10) });
      }
      log(`✗ 拒绝并拉黑：${c.name}（${c.url}）`);
    }
    const pickedKeys = new Set(picked.map((c) => normalize(c.url)));
    const rest = candidates.filter((c) => !pickedKeys.has(normalize(c.url)));
    fs.writeFileSync(CANDIDATES, JSON.stringify(rest, null, 2) + '\n', 'utf8');
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n', 'utf8');
    log(`\n已写回。待审核 ${candidates.length} → ${rest.length}，拉黑 ${state.blocked.length} 个。`);
    return;
  }

  // ---------- --prune ----------
  if (mode === 'prune') {
    const day = new Date().toISOString().slice(0, 10);
    const keep = [];
    const gone = [];
    for (const c of probed) {
      const dead = c.now.status !== 'ok';
      const first = c.firstFailedAt || (dead ? day : null);
      const ageDays = first ? Math.round((Date.parse(day) - Date.parse(first)) / 86400000) : 0;
      if (dead && ageDays >= PRUNE_DAYS) gone.push({ ...c, firstFailedAt: first });
      else keep.push({ ...candidates.find((x) => normalize(x.url) === normalize(c.url)), firstFailedAt: dead ? first : undefined });
    }
    for (const g of gone) log(`清理 ${g.name}（已失效 ${PRUNE_DAYS} 天以上）`);
    const cleaned = keep.map((c) => {
      const o = { name: c.name, url: c.url, from: c.from, hits: c.hits };
      if (c.firstFailedAt) o.firstFailedAt = c.firstFailedAt;
      return o;
    });
    fs.writeFileSync(CANDIDATES, JSON.stringify(cleaned, null, 2) + '\n', 'utf8');
    log(`\n待审核 ${candidates.length} → ${cleaned.length}（清理 ${gone.length} 个）`);
    return;
  }

  // ---------- 合并（--all 或指定序号）----------
  const targets = mode === 'all' ? probed : picks.map((n) => probed[n - 1]).filter(Boolean);
  if (!targets.length) {
    log('没有有效序号。用 --list 看序号。');
    process.exit(1);
  }

  const existingKeys = new Set(sources.map((s) => normalize(s.url)));
  const liveHosts = new Set(sources.map((s) => hostOf(s.url)).filter(Boolean));

  // 正式清单的片名指纹，用于同库判断
  const liveFp = (await mapLimit(sources, CONCURRENCY, async (s) => ({
    url: s.url, name: s.name, titles: (await probe(s.url, SAME_LIB_WORD)).titles,
  }))).filter((f) => f.titles.length > 0);

  const promoted = [];
  const skipped = [];

  for (const c of targets) {
    const key = normalize(c.url);
    const host = hostOf(c.url);

    if (c.now.status !== 'ok' || c.now.hits === 0) {
      skipped.push({ c, why: `当前不可用（${c.now.reason || '搜不到内容'}）` });
      continue;
    }
    if (existingKeys.has(key)) {
      skipped.push({ c, why: '已在清单里（URL 相同）' });
      continue;
    }
    if (host && liveHosts.has(host)) {
      skipped.push({ c, why: `域名 ${host} 已在清单里` });
      continue;
    }

    const fp = (await probe(c.url, SAME_LIB_WORD)).titles;
    if (fp.length > 0) {
      const same = liveFp.find((l) => jaccard(fp, l.titles) >= SAME_LIB_JACCARD);
      if (same) {
        skipped.push({ c, why: `与 ${same.name} 同库（Jaccard ${jaccard(fp, same.titles).toFixed(2)}）` });
        continue;
      }
      liveFp.push({ url: c.url, name: c.name, titles: fp });
    }

    promoted.push({ name: c.name, url: c.url });
    existingKeys.add(key);
    if (host) liveHosts.add(host);
    log(`✓ 合并 ${c.name}（${c.url}）`);
  }

  for (const s of skipped) log(`  跳过 ${s.c.name}：${s.why}`);

  if (promoted.length === 0) {
    log('\n没有可合并的候选，清单未改动。');
    return;
  }

  const newSources = sources.concat(promoted);
  const promotedKeys = new Set(promoted.map((p) => normalize(p.url)));
  const restCandidates = candidates.filter((c) => !promotedKeys.has(normalize(c.url)));

  fs.writeFileSync(SOURCES, JSON.stringify(newSources, null, 2) + '\n', 'utf8');
  fs.writeFileSync(CANDIDATES, JSON.stringify(restCandidates, null, 2) + '\n', 'utf8');
  log(`\n清单 ${sources.length} → ${newSources.length}，待审核 ${candidates.length} → ${restCandidates.length}`);
  log('已写回 sources.json。提交后线上清单即更新。');
}

main().catch((e) => {
  console.error('✗ 未捕获错误：', e);
  process.exit(1);
});
