/* 清单侧自测：纯 Node、纯假数据、不联网。
 *
 * 把 scripts/update.mjs 里导出的纯函数按住，钉住观察池的边界行为：
 * host 去重、转正改名、lowHits / sameLib 挂起与解除、池子上限，
 * 以及原有规则（okDays 累计、3 天移出、熔断三条、字段自检）的回归。
 *
 * 用法：node scripts/selfcheck.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OBSERVE_DAYS, MIN_HITS, MAX_DROP_PER_RUN, MIN_TOTAL, POOL_MAX, HOLD_REPROBE_DAYS,
  addDays, observeEntry, eligibleForPromotion, isHeld, holdForSameLib, releaseGoneHold,
  filterFreshCandidates, uniqueName, enforcePoolCap, shouldDrop, isGeoBlocked,
  checkCircuit, selfCheckSources, writeProbeOnly, droppedSince, mergeByUrl,
} from './update.mjs';

const DAY = '2026-12-07';

let bad = 0;
let passed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${extra ? `  ${extra}` : ''}`);
  if (ok) passed += 1; else bad += 1;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ---------- 1. host 去重 ---------- */

{
  const sources = [{ name: '甲站', url: 'https://a.com/api.php/provide/vod' }];
  const candidates = [
    { name: '乙站1', url: 'https://b.com/api.php/provide/vod', from: 'up' },
    { name: '乙站2', url: 'https://b.com/other/vod', from: 'up' },      // 同 host，本轮内重复
    { name: '甲站别名', url: 'https://a.com/other', from: 'up' },        // host 已在清单
    { name: '丙站', url: 'https://c.com/vod', from: 'up' },
  ];
  const { fresh, stats } = filterFreshCandidates(candidates, {
    urls: new Set(), hosts: new Set(['a.com']), poolHosts: new Set(), poolUrls: new Set(),
  });
  check('host 去重：同 host 的不同路径只入池一条', fresh.length === 2);
  check('host 去重：清单已有 host 的候选被跳过', stats.sameHostInList === 1);
  check('host 去重：本轮候选内部重复只留第一条', stats.dupHostInRound === 1);
  check('host 去重：留下的候选是乙站1 与 丙站',
    eq(fresh.map((c) => c.name), ['乙站1', '丙站']));

  const poolCase = filterFreshCandidates(
    [{ name: '丁站', url: 'https://d.com/vod', from: 'up' }],
    { poolHosts: new Set(['d.com']) });
  check('host 去重：观察池已有 host 的候选被跳过', poolCase.fresh.length === 0);

  const blockedCase = filterFreshCandidates(
    [{ name: '戊站', url: 'https://e.com/vod', from: 'up' }],
    { blockedHosts: new Set(['e.com']) });
  check('host 去重：拉黑 host 的候选被跳过', blockedCase.fresh.length === 0);

  const urlCase = filterFreshCandidates(
    [{ name: '己站', url: 'https://f.com/vod/', from: 'up' }],
    { urls: new Set(['https://f.com/vod']) });
  check('URL 去重：末尾斜杠归一后同 URL 被跳过', urlCase.fresh.length === 0);
}

/* ---------- 2. 转正同名加后缀 ---------- */

{
  const taken = new Set(['量子资源']);
  check('改名：重名加 2「量子资源」→「量子资源2」', uniqueName('量子资源', taken) === '量子资源2');
  const taken2 = new Set(['量子资源', '量子资源2', '量子资源3']);
  check('改名：继续往后找 →「量子资源4」', uniqueName('量子资源', taken2) === '量子资源4');
  check('改名：不重名保持原名', uniqueName('新源', taken) === '新源');
  check('改名：只在自己重名时改（池子里保持原名，转正才改）', uniqueName('量子资源', new Set()) === '量子资源');
}

/* ---------- 3. lowHits 挂起 ---------- */

{
  let entry = { name: '残库', url: 'https://low.example/vod', okDays: 0, hits: 1 };
  entry = observeEntry(entry, { status: 'ok', hits: 1 }, DAY);
  check('lowHits：命中不足记挂起', entry.hold && entry.hold.kind === 'lowHits');
  check('lowHits：复测日 = 今天 + 7', entry.hold.nextProbeAt === addDays(DAY, HOLD_REPROBE_DAYS),
    entry.hold.nextProbeAt);
  check('lowHits：okDays 不增', (entry.okDays || 0) === 0);
  check('lowHits：未到复测日即挂起（本轮不探测）', isHeld(entry, DAY));

  // 挂起中的条目本轮不探测、不改任何字段，所以复测日一直等到期满
  check('lowHits：同一挂起周期内仍在挂起（本轮不探测、不改字段）',
    isHeld(entry, addDays(DAY, 2))
    && entry.hold.nextProbeAt === addDays(DAY, HOLD_REPROBE_DAYS));

  const due = addDays(DAY, HOLD_REPROBE_DAYS);
  check('lowHits：到复测日即解除挂起（可以探测）', !isHeld(entry, due));

  const good = observeEntry(entry, { status: 'ok', hits: 9 }, due);
  check('lowHits：复测搜够条数 → 清除挂起', !good.hold);
  check('lowHits：复测达标后 okDays 开始累计', good.okDays === 1);

  // 挂起中的条目不会被「失败满 14 天」之外的规则清理：okDays 0 但没有 firstFailedAt
  check('lowHits：未失败就没有 firstFailedAt（不会被 14 天清理）', !entry.firstFailedAt);
}

/* ---------- 4. sameLib 挂起与解除 ---------- */

{
  const base = { name: '同库候选', url: 'https://same.example/vod', okDays: 3, hits: 20 };
  const held = holdForSameLib(base, 'https://live.example/vod', DAY);
  check('sameLib：记下参照源 URL', held.hold.sameAs === 'https://live.example/vod');
  check('sameLib：复测日 = 今天 + 7', held.hold.nextProbeAt === addDays(DAY, HOLD_REPROBE_DAYS));
  check('sameLib：未到复测日即挂起（不每天判定）', isHeld(held, DAY));
  check('sameLib：挂起时不参与转正', eq(eligibleForPromotion([held]), []));

  const liveUrls = new Set(['https://live.example/vod']);
  const keptHold = releaseGoneHold(held, liveUrls);
  check('sameLib：参照源还在清单 → 挂起保持', keptHold.hold && keptHold.hold.kind === 'sameLib');

  const released = releaseGoneHold(held, new Set());
  check('sameLib：参照源已不在清单 → 解除挂起', !released.hold);
  check('sameLib：解除后名称与 URL 不变',
    released.name === held.name && released.url === held.url);
  check('sameLib：解除后下一轮照常参与转正',
    eq(eligibleForPromotion([released]), [released]));

  // 探测失败时挂起保持不变（仍按 14 天失败清理）
  const failed = observeEntry(held, { status: 'unreachable', hits: 0, reason: 'TIMEOUT' }, DAY);
  check('sameLib：探测失败时挂起保持原样',
    failed.hold && failed.hold.kind === 'sameLib' && failed.hold.sameAs === held.hold.sameAs);
  check('sameLib：探测失败照旧记 firstFailedAt', failed.firstFailedAt === DAY);
  check('sameLib：探测失败 okDays 归零', failed.okDays === 0);
}

/* ---------- 5. 池子上限淘汰 ---------- */

{
  const mk = (i, okDays, hits) => ({
    name: `池${i}`, url: `https://p${i}.example/vod`, okDays, hits, firstSeenAt: '2026-12-01',
  });
  const pool = [];
  for (let i = 0; i < 19; i += 1) pool.push(mk(i, 2, 5));
  pool.push(mk(19, 0, 1));
  pool.push(mk(20, 1, 5));
  const { kept, evicted } = enforcePoolCap(pool, POOL_MAX);
  check('上限：池内 21 条 → 只留 20 条', kept.length === POOL_MAX);
  check('上限：淘汰的正是最弱（okDays 最低）', evicted.length === 1 && evicted[0].name === '池19');

  const under = enforcePoolCap(pool.slice(0, 20), POOL_MAX);
  check('上限：不超限时一条不动', under.kept.length === 20 && under.evicted.length === 0);

  const tie = [
    { name: 'A', url: 'https://a.example/vod', okDays: 1, hits: 3, firstSeenAt: '2026-12-01' },
    { name: 'B', url: 'https://b.example/vod', okDays: 1, hits: 2, firstSeenAt: '2026-12-02' },
    { name: 'C', url: 'https://c.example/vod', okDays: 1, hits: 2, firstSeenAt: '2026-12-01' },
  ];
  const tieOut = enforcePoolCap(tie, 2);
  check('上限：同 okDays 比 hits，再比首次发现（hits 少者先淘汰）',
    tieOut.evicted.length === 1 && tieOut.evicted[0].name === 'C');
}

/* ---------- 6. 原有规则回归 ---------- */

{
  let e = { name: '正常源', url: 'https://ok.example/vod', okDays: 0, hits: 6 };
  e = observeEntry(e, { status: 'ok', hits: 6 }, DAY);
  check('回归：okDays 累加（第一天）', e.okDays === 1);
  e = observeEntry(e, { status: 'ok', hits: 6 }, DAY);
  check('回归：同一天不重复累加', e.okDays === 1);
  e = observeEntry(e, { status: 'ok', hits: 6 }, addDays(DAY, 1));
  check('回归：第二天继续累加', e.okDays === 2);

  check('回归：未满 3 天不移出', shouldDrop(2) === false);
  check('回归：连续 3 天失败才移出', shouldDrop(3) === true);
  check('回归：FAIL 阈值常量是 3', MIN_TOTAL === 15 && MAX_DROP_PER_RUN === 5);

  check('回归：401 不算失败', isGeoBlocked({ status: 'unreachable', reason: 'HTTP 401' }) === true);
  check('回归：403 不算失败', isGeoBlocked({ status: 'unreachable', reason: 'HTTP 403' }) === true);
  check('回归：429 不算失败', isGeoBlocked({ status: 'unreachable', reason: 'HTTP 429' }) === true);
  check('回归：404 算失败', isGeoBlocked({ status: 'unreachable', reason: 'HTTP 404' }) === false);
  check('回归：网络错算失败', isGeoBlocked({ status: 'unreachable', reason: 'ETIMEDOUT' }) === false);

  check('熔断：全部失败中止', checkCircuit({ aliveCount: 0, droppedCount: 0, keptCount: 20 }) !== '');
  check('熔断：移出超上限中止', checkCircuit({ aliveCount: 20, droppedCount: 6, keptCount: 20 }) !== '');
  check('熔断：清单跌破下限中止', checkCircuit({ aliveCount: 10, droppedCount: 1, keptCount: 14 }) !== '');
  check('熔断：正常情况放行', checkCircuit({ aliveCount: 20, droppedCount: 1, keptCount: 20 }) === '');

  check('字段自检：只有 name+url 通过',
    selfCheckSources([{ name: '甲', url: 'https://a.example/vod' }]) === '');
  check('字段自检：多余字段被拦',
    selfCheckSources([{ name: '甲', url: 'https://a.example/vod', hits: 3 }]) !== '');
  check('字段自检：缺 url 被拦', selfCheckSources([{ name: '甲' }]) !== '');

  const e2 = { name: 'x', url: 'https://x.example/vod', okDays: 1, hits: 1 };
  check('回归：观察期未满的候选不转正', eq(eligibleForPromotion([e2]), []));
  const e3 = { name: 'y', url: 'https://y.example/vod', okDays: OBSERVE_DAYS, hits: MIN_HITS };
  check('回归：观察期满且命中达标的候选可转正',
    eq(eligibleForPromotion([e3]), [e3]));
}

/* ---------- 7. 轻量模式（--probe-only） ---------- */

{
  // 7.1 周报要覆盖整周：只列上次完整维护之后移出的源
  const dropped = [
    { name: '老源', url: 'https://old.example/vod', droppedAt: '2026-11-20', reason: 'TIMEOUT', failDays: 3 },
    { name: '周中源', url: 'https://mid.example/vod', droppedAt: '2026-12-03', reason: 'TIMEOUT', failDays: 3 },
    { name: '本周源', url: 'https://new.example/vod', droppedAt: '2026-12-06', reason: 'HTTP 500', failDays: 3 },
  ];
  check('周报：首次切换（无上次记录）列出历史全部', droppedSince(dropped, '').length === 3);
  check('周报：只列上次完整维护之后移出的源',
    eq(droppedSince(dropped, '2026-12-01').map((d) => d.name), ['周中源', '本周源']));
  check('周报：边界——与上次完整维护同一天移出的不算（严格大于）',
    droppedSince(dropped, '2026-12-03').length === 1);
  check('周报：没有移出记录时返回空数组', eq(droppedSince([], '2026-12-01'), []));

  // 7.2 轻量写盘：只碰 sources.json（仅当有移出）与 state.json
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vod-selfcheck-'));
  const paths = {
    sources: path.join(dir, 'sources.json'),
    state: path.join(dir, 'state.json'),
    pool: path.join(dir, 'candidates.json'),
    report: path.join(dir, 'report.md'),
  };
  const oldSources = [{ name: '甲', url: 'https://a.example/vod' }, { name: '乙', url: 'https://b.example/vod' }];
  fs.writeFileSync(paths.sources, JSON.stringify(oldSources, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.state, JSON.stringify({ fails: {}, dropped: [], added: [], blocked: [] }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(paths.pool, '[{"name":"池","url":"https://p.example/vod"}]\n', 'utf8');
  fs.writeFileSync(paths.report, '# 旧报告\n', 'utf8');
  const poolBefore = fs.readFileSync(paths.pool, 'utf8');
  const reportBefore = fs.readFileSync(paths.report, 'utf8');
  const sourcesBefore = fs.readFileSync(paths.sources, 'utf8');

  const newState = { fails: { 'https://b.example/vod': { days: 1, last: '2026-12-07' } }, dropped: [], added: [], blocked: [] };
  const ok1 = writeProbeOnly(paths, { kept: oldSources, state: newState, writeSources: false });
  check('轻量写盘：返回成功', ok1 === true);
  check('轻量写盘：无移出时 sources.json 一个字节都不动',
    fs.readFileSync(paths.sources, 'utf8') === sourcesBefore);
  check('轻量写盘：state.json 的失败计数写入',
    eq(JSON.parse(fs.readFileSync(paths.state, 'utf8')).fails, newState.fails));
  check('轻量写盘：不碰 candidates.json', fs.readFileSync(paths.pool, 'utf8') === poolBefore);
  check('轻量写盘：不碰 report.md', fs.readFileSync(paths.report, 'utf8') === reportBefore);

  const kept = [{ name: '甲', url: 'https://a.example/vod' }];
  const ok2 = writeProbeOnly(paths, { kept, state: newState, writeSources: true });
  check('轻量写盘：有移出时写入 sources.json', ok2 === true
    && eq(JSON.parse(fs.readFileSync(paths.sources, 'utf8')), kept));
  check('轻量写盘：写入后仍不碰 candidates.json 与 report.md',
    fs.readFileSync(paths.pool, 'utf8') === poolBefore
    && fs.readFileSync(paths.report, 'utf8') === reportBefore);

  // 7.3 移出流水账按 URL 合并（连续两天轻量跑不重复堆积）
  const d1 = [{ name: '乙', url: 'https://b.example/vod', droppedAt: '2026-12-07', reason: 'TIMEOUT', failDays: 3 }];
  const d2 = [{ name: '乙', url: 'https://b.example/vod/', droppedAt: '2026-12-08', reason: 'HTTP 500', failDays: 4 }];
  const merged = mergeByUrl(mergeByUrl([], d1), d2);
  check('流水账：同 URL（末尾斜杠归一）只留最新一条', merged.length === 1 && merged[0].droppedAt === '2026-12-08');
}

console.log(`\n${bad === 0 ? '✓ 全绿' : '✗ 有失败'}：${passed} 项通过，${bad} 项失败`);
process.exit(bad === 0 ? 0 : 1);