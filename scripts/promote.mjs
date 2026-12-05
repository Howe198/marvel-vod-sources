/* 候选审核 / 后悔药：观察池与正式清单的人工兜底。
 *
 * 自动模式（scripts/update.mjs）会把观察期满的候选直接转正；
 * 这个脚本保留人工入口，用于「自动合并难免混进不想要的源」之后的补救。
 *
 * 用法：
 *   node scripts/promote.mjs --list                 列出观察池候选（okDays / hits / 首次发现）
 *   node scripts/promote.mjs <序号> [<序号>...]      人工合并指定候选（先重新探测，失效的跳过）
 *   node scripts/promote.mjs --ban <名称或URL>       把已在正式清单里的源移出并永久拉黑
 *   node scripts/promote.mjs --reject <序号>...      拒绝观察池里的候选并拉黑
 *   node scripts/promote.mjs --prune                清理失效超过 14 天的候选
 *
 * 【拉黑】
 *   被 ban / reject 的源写进 state.json 的 blocked，update.mjs 永不再自动加回。
 * 【合并前必做】
 *   重新探测；同 URL / 同域名 / 同库检查，与正式清单重复的一律跳过。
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
const today = () => new Date().toISOString().slice(0, 10);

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
  const out = { mode: '', picks: [], ban: [], reject: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--list') out.mode = 'list';
    else if (a === '--prune') out.mode = 'prune';
    else if (a === '--ban') {
      out.mode = 'ban';
      while (args[i + 1] && !args[i + 1].startsWith('--')) out.ban.push(args[++i]);
    } else if (a === '--reject') {
      out.mode = 'reject';
      while (args[i + 1] && !args[i + 1].startsWith('--')) out.reject.push(Number(args[++i]));
    } else if (!a.startsWith('--') && out.mode === '') {
      out.mode = 'pick';
      out.picks.push(Number(a));
    }
  }
  return out;
}

function writeBack(sources, state, pool) {
  const snap = {
    sources: fs.readFileSync(SOURCES, 'utf8'),
    state: fs.readFileSync(STATE, 'utf8'),
    pool: fs.existsSync(CANDIDATES) ? fs.readFileSync(CANDIDATES, 'utf8') : null,
  };
  fs.writeFileSync(SOURCES, JSON.stringify(sources, null, 2) + '\n', 'utf8');
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.writeFileSync(CANDIDATES, JSON.stringify(pool, null, 2) + '\n', 'utf8');

  const back = readJson(SOURCES, null);
  if (!back || JSON.stringify(back) !== JSON.stringify(sources)) {
    fs.writeFileSync(SOURCES, snap.sources, 'utf8');
    fs.writeFileSync(STATE, snap.state, 'utf8');
    if (snap.pool != null) fs.writeFileSync(CANDIDATES, snap.pool, 'utf8');
    log('✗ 写盘后读回校验失败，已回滚到写前快照');
    process.exit(1);
  }
}

async function main() {
  const { mode, picks, ban, reject } = parseArgs();
  if (!mode) {
    log('用法见文件头注释。常用：--list / <序号> / --ban <名称或URL> / --reject <序号> / --prune');
    process.exit(1);
  }

  const sources = readJson(SOURCES, []);
  const state = readJson(STATE, { fails: {}, dropped: [], added: [], blocked: [] });
  const pool = readJson(CANDIDATES, []);
  state.blocked = state.blocked || [];
  state.added = state.added || [];
  const day = today();

  // ---------- --ban：从正式清单移出并永久拉黑 ----------
  if (mode === 'ban') {
    if (!ban.length) {
      log('没有给出要拉黑的名称或 URL。');
      process.exit(1);
    }
    const wanted = new Set(ban.map((b) => normalize(b)));
    const hit = sources.filter((s) => wanted.has(normalize(s.url)) || ban.includes(s.name));
    if (!hit.length) {
      log(`清单里没有找到：${ban.join('、')}。用 --list 或直接看 sources.json。`);
      process.exit(1);
    }
    const hitKeys = new Set(hit.map((s) => normalize(s.url)));
    for (const s of hit) {
      if (!state.blocked.some((b) => normalize(b.url) === normalize(s.url))) {
        state.blocked.push({ name: s.name, url: s.url, blockedAt: day });
      }
      log(`✗ 已移出并拉黑：${s.name}（${s.url}）`);
    }
    const newSources = sources.filter((s) => !hitKeys.has(normalize(s.url)));
    const newPool = pool.filter((c) => !hitKeys.has(normalize(c.url)));
    writeBack(newSources, state, newPool);
    log(`\n清单 ${sources.length} → ${newSources.length}，拉黑名单 ${state.blocked.length} 个。`);
    log('再跑 update.mjs 不会把它加回来。');
    return;
  }

  if (pool.length === 0 && mode !== 'prune') {
    log('观察池是空的，没有可处理的候选。');
    return;
  }

  // ---------- 重新探测全部候选 ----------
  const probed = await mapLimit(pool, CONCURRENCY, async (c) => ({
    ...c,
    now: await probe(c.url, PROBE_WORD),
  }));

  // ---------- --list ----------
  if (mode === 'list') {
    log(`观察池候选 ${pool.length} 个：\n`);
    probed.forEach((c, i) => {
      const r = c.now;
      const tag = r.status === 'ok' ? (r.hits > 0 ? '可用    ' : '搜不到  ') : r.status === 'invalid' ? '格式不对' : '连不上  ';
      log(`  [${String(i + 1).padStart(2)}] ${tag} okDays=${String(c.okDays || 0).padStart(2)} hits=${String(r.hits).padStart(2)}  ${c.name}`);
      log(`        ${c.url}`);
      log(`        来源 ${c.from || '-'} ｜ 首次发现 ${c.firstSeenAt || '-'}${r.reason ? ` | ${r.reason}` : ''}`);
    });
    log('\n合并：node scripts/promote.mjs <序号>...   拒绝：--reject <序号>...   拉黑：--ban <名称或URL>');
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
        state.blocked.push({ name: c.name, url: c.url, blockedAt: day });
      }
      log(`✗ 拒绝并拉黑：${c.name}（${c.url}）`);
    }
    const pickedKeys = new Set(picked.map((c) => normalize(c.url)));
    const rest = pool.filter((c) => !pickedKeys.has(normalize(c.url)));
    writeBack(sources, state, rest);
    log(`\n已写回。观察池 ${pool.length} → ${rest.length}，拉黑 ${state.blocked.length} 个。`);
    return;
  }

  // ---------- --prune ----------
  if (mode === 'prune') {
    const dayMs = Date.parse(day);
    const keep = [];
    const gone = [];
    for (const c of probed) {
      const dead = c.now.status !== 'ok';
      const first = c.firstFailedAt || (dead ? day : null);
      const age = first ? Math.round((dayMs - Date.parse(first)) / 86400000) : 0;
      if (dead && age >= PRUNE_DAYS) gone.push({ ...c, firstFailedAt: first });
      else keep.push(c);
    }
    for (const g of gone) log(`清理 ${g.name}（已失效 ${PRUNE_DAYS} 天以上）`);
    const cleaned = keep.map((c) => {
      const o = {
        name: c.name,
        url: c.url,
        from: c.from,
        firstSeenAt: c.firstSeenAt,
        lastOkAt: c.lastOkAt,
        okDays: c.okDays || 0,
        hits: c.hits || 0,
      };
      if (c.firstFailedAt) o.firstFailedAt = c.firstFailedAt;
      return o;
    });
    writeBack(sources, state, cleaned);
    log(`\n观察池 ${pool.length} → ${cleaned.length}（清理 ${gone.length} 个）`);
    return;
  }

  // ---------- 人工合并指定序号 ----------
  const targets = picks.map((n) => probed[n - 1]).filter(Boolean);
  if (!targets.length) {
    log('没有有效序号。用 --list 看序号。');
    process.exit(1);
  }

  const existingKeys = new Set(sources.map((s) => normalize(s.url)));
  const liveHosts = new Set(sources.map((s) => hostOf(s.url)).filter(Boolean));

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
  const restCandidates = pool.filter((c) => !promotedKeys.has(normalize(c.url)));
  state.added = mergeByUrl(state.added,
    promoted.map((p) => ({ name: p.name, url: p.url, from: 'manual', hits: 0, addedAt: day })));

  writeBack(newSources, state, restCandidates);
  log(`\n清单 ${sources.length} → ${newSources.length}，观察池 ${pool.length} → ${restCandidates.length}`);
  log('已写回 sources.json。提交后线上清单即更新。');
}

function mergeByUrl(list, items) {
  const out = (list || []).slice();
  for (const it of items) {
    const k = normalize(it.url);
    const i = out.findIndex((x) => normalize(x.url) === k);
    if (i >= 0) out[i] = it;
    else out.push(it);
  }
  return out;
}

main().catch((e) => {
  console.error('✗ 未捕获错误：', e);
  process.exit(1);
});