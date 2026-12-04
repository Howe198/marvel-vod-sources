# 我的片单 · 点播源清单

给 iOS App「我的片单」用的点播源清单，每天自动测活、剔除失效、补充候选。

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
| `sources.json` | **正式清单**，App 导入的就是这个 |
| `candidates.json` | 待审核候选，通过了全部护栏但**未自动进清单**，人工看过再合并 |
| `state.json` | 连续失败天数、移出记录、新增记录（不进 App） |
| `report.md` | 最近一次的维护报告 |

## 每天做什么

GitHub Actions 每天北京时间 04:17 跑一次（`ubuntu-latest`，公开仓库免费不限额）：

1. **测活**：用与 App 的 `VodClient.check()` 完全相同的口径逐个探测
2. **剔除**：连续 **3 天**失败才移出清单（单次网络抖动不杀源）
3. **补充**：从 2 个固定上游拉候选，过护栏后进 `candidates.json`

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
| 同域名 | 域名已在清单里的跳过（同一站的不同路径写法只留一个） |
| 同库 | 与现有源片名 Jaccard ≥ 0.6 的跳过 |
| 数量 | 每次最多新增 5 个 |
| 落地 | 进 `candidates.json` 待审核，**不自动进 `sources.json`** |

### 为什么不自动合并候选

自动加源的风险是上游塞进你无法验证的东西。候选进 `candidates.json` 后，
人工确认再合并到 `sources.json`，源的选择权留在自己手里。

## 审核候选

`update.mjs` 只负责把候选放进待审核区，**合并必须由人确认后执行**：

```bash
node scripts/promote.mjs --list          # 列出候选，带当前可用性
node scripts/promote.mjs 1 3             # 合并第 1、3 个
node scripts/promote.mjs --all           # 合并全部（失效的自动跳过）
node scripts/promote.mjs --reject 2      # 拒绝并拉黑，永不再作为候选
node scripts/promote.mjs --prune         # 清理失效超过 14 天的候选
```

合并前会重新探测，并检查是否与正式清单同 URL / 同域名 / 同库。
候选进待审核区后可能已经死了，不能凭当时的 `hits` 合并。

被拒绝的候选写进 `state.json` 的 `blocked`，`update.mjs` 不再把它放进待审核区
—— 不拉黑的话它每天都会重新出现。

## 手动跑

```bash
node scripts/update.mjs --dry-run   # 只报告，不写文件
node scripts/update.mjs             # 实际写入
```

也可以在 GitHub 网页端 Actions 页面手动触发，勾选 dry_run。

## 失效源的处理

源会腐烂，采集站换域名频繁。移出的源记录在 `state.json` 的 `dropped` 里，
含移出日期与原因，可以随时捞回来。

**注意**：清单更新了，App 不会自动拉取——App 没有后台任务，导入也是只增不减。
换机或想更新时，在 App 里重新导入一次链接即可。
