# 我的片单 · 点播源清单

给 iOS App「我的片单」用的点播源清单，每天自动测活、剔除失效、观察候选并自动转正。

**本仓库只放源清单与维护脚本，不含任何 App 源码。**

## 清单地址

```
https://raw.githubusercontent.com/Howe198/marvel-vod-sources/main/sources.json
```

在 App 里：**点播源 → 从链接导入** → 粘贴上面的地址。

格式是 App 直接认的 JSON 数组：

```json
[
  { "name": "红牛资源", "url": "https://www.hongniuzy2.com/api.php/provide/vod" }
]
```

## 文件说明

| 文件 | 作用 |
|---|---|
| `sources.json` | **正式清单**，App 导入的就是这个；每条只有 `name` + `url` |
| `candidates.json` | **观察池**，通过护栏但还没满观察期的候选，每天继续复测 |
| `state.json` | 连续失败天数、移出记录、新增记录、人工拉黑名单（不进 App） |
| `report.md` | 最近一次的维护报告 |

## 每天做什么

GitHub Actions 每天北京时间 04:17 跑一次（`ubuntu-latest`，公开仓库免费不限额）：

1. **测活**：用与 App 的 `VodClient.check()` 完全相同的口径逐个探测
2. **剔除**：连续 **3 天**失败才移出清单（单次网络抖动不杀源）
3. **补充**：从 2 个固定上游拉候选，过护栏后进 `candidates.json`（观察池）
4. **自动转正**：观察池里连续存活满 **2 天**、且探测搜到 ≥ **3 条**的候选，
   自动合并进 `sources.json`，不再需要人工点审核

### 探测口径（与 App 一致）

- 请求：`base` 上追加 `ac=detail&wd=测试&pg=1&at=json`
- UA：iPhone Safari 17.0；超时 15s
- 判定：HTTP 2xx 且能解析出 `list` → 可用；解析不出 → 格式不对；网络/HTTP 失败 → 连不上
- `list` 为空数组仍判可用（与 App 行为一致）

### 403/429 不算源失效

GitHub runner 在美国，**部分采集站对境外 IP 返回 403**，而家宽/手机网络下完全正常。

实测：百度云资源在本机 `hits=6`，在 runner 上 `HTTP 403`。

所以 HTTP 401/403/429 一律**不计入失败天数、不移出清单**，只在 `report.md` 里记一笔。
否则这类源会被误删，而它在你手机上一直是好的。

### 补充候选的护栏

| 护栏 | 规则 |
|---|---|
| 来源 | 只从 `lib/upstreams.mjs` 里固定的 2 个上游取，不自由发挥 |
| 探测 | 必须通过 App 同口径探测，且 `hits > 0`（「活着但搜不到」不要） |
| 同域名 | 域名已在清单/观察池里的跳过（同一站的不同路径写法只留一个） |
| 同库 | 与现有源片名 Jaccard ≥ 0.6 的跳过 |
| 拉黑 | `state.blocked` 里的源永不再进观察池 |
| 刚移出 | 刚被移出的源不立刻加回，避免「删了又加」来回抖 |

### 自动转正的阈值

都集中在 `scripts/update.mjs` 文件顶部，改一行即可：

| 常量 | 默认 | 含义 |
|---|---|---|
| `OBSERVE_DAYS` | 2 | 候选要在观察池里连续存活这么多天，才自动转正 |
| `MIN_HITS` | 3 | 自动转正要求探测搜到 ≥ 3 条（只搜到 1 条的多半是残库） |
| `MAX_ADD_PER_RUN` | 3 | 单次运行最多转正几个 |
| `MAX_TOTAL` | 40 | 清单总条数上限，达到后不再新增 |
| `MAX_DROP_PER_RUN` | 5 | 单次运行最多移出几个，超过视为异常（熔断） |
| `MIN_TOTAL` | 15 | 清单条数不得跌破这个数（熔断） |

自动模式仍然保守：任何环节异常都**不会产出空清单或被污染的清单**——
移出数超限、清单条数跌破下限、探测全部失败、写盘后读回不一致，都会中止写入并保留原清单。

## 后悔药：撤销某个自动加进来的源

自动合并难免混进不想要的源，用一条命令移出并永久拉黑：

```bash
node scripts/promote.mjs --ban <名称或URL>   # 从正式清单移出，写进 state.blocked
```

之后 `update.mjs` 不会再把它加回来。想解除拉黑，从 `state.json` 的 `blocked` 里删掉那一条即可。

## 查看与人工兜底

```bash
node scripts/promote.mjs --list        # 列出观察池候选：okDays / hits / 首次发现时间
node scripts/promote.mjs 1 3           # 人工合并第 1、3 个（先重新探测，失效的跳过）
node scripts/promote.mjs --reject 2    # 拒绝观察池里的候选并拉黑
node scripts/promote.mjs --prune       # 清理失效超过 14 天的候选
```

日常不需要人工审核；这些命令只在想提前合并、或撤销自动结果时用。

## 手动跑

```bash
node scripts/update.mjs --dry-run   # 只报告，不写文件
node scripts/update.mjs             # 实际写入
```

也可以在 GitHub 网页端 Actions 页面手动触发，勾选 dry_run。

## 今天自动改了什么

看 `report.md`，每天如实记录：

- 清单条数变化、本次移出（名称 / 连续失败天数 / 原因）
- 本次自动转正（名称 / 来源上游 / hits / 观察天数）
- 观察池现状（几个、各自 okDays）
- 被源站拒绝（403/429）原样保留的源
- 两个上游的状态

## 失效源的处理

源会腐烂，采集站换域名频繁。移出的源记录在 `state.json` 的 `dropped` 里，
含移出日期与原因，可以随时捞回来。

**注意**：清单更新了，App 不会自动拉取——App 只在打开点播源页时按订阅链接同步一次。
换机或想更新时，在 App 里重新导入一次链接即可。