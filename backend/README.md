# 银龄安伴 · 本地后端

零依赖（Node 原生 `http` 模块），把 `mock/` 引擎直接跑成真 HTTP 服务。
**50 个契约端点与 mock 模式共用同一份业务代码，口径永远一致。**

> 路由条数以 `GET /health` 返回的 `routes` 字段为准（当前 50）。改了 `mock/index.js` 后以该值为准，别信文档里的数字。

## 快速开始

```bash
# 1. 起服务（默认 127.0.0.1:3000）
npm run server

# 2. 自检（同进程起临时实例，打 11 条关键路径断言，不污染正式数据）
npm run server:smoke

# 3. 探活
curl http://127.0.0.1:3000/health
```

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `DB_FILE` | `backend/data/db.json` | 数据文件。`npm run server:smoke` 会指到临时文件，不污染正式数据 |

## 联调常用参数（易踩坑，先看这里）

种子数据只有**一位老人**：`elder-demo-001`（「爸爸」）。
用别的 `elderId` 查询不会报错，只会返回空列表——容易误判成"接口坏了"。

```bash
# 今日用药计划
curl "http://127.0.0.1:3000/api/plan/today?elderId=elder-demo-001&date=2026-09-21"
```

用药确认 `POST /api/record/confirm` 的入参**不是** `date` / `time` / `status`：

```jsonc
{
  "planId": "plan-001",
  "scheduledAt": "2026-09-21 08:00",   // 单个字段，yyyy-MM-dd HH:mm
  "action": "taken",                    // taken | snooze | skipped | undo
  "idempotencyKey": "可省略"             // 默认 elderId:planId:yyyyMMdd:HH:mm
}
```

```bash
curl -X POST http://127.0.0.1:3000/api/record/confirm \
  -H "Content-Type: application/json" \
  -d '{"planId":"plan-001","scheduledAt":"2026-09-21 08:00","action":"taken"}'
# → {"recordId":"record-1001","status":"taken","quotaBack":1,"nextRemindAt":null}
```

- 同幂等键重复提交 → `quotaBack` 从 1 变 0（不重复记账）
- `action: "snooze"` → `nextRemindAt` 为 T+15 分钟，且**持久化**（重启后仍在）
- 同一顿从 `snooze` 改成 `taken` → 走「更正」分支，`revised: true`，副作用先撤销再重算
- `action: "undo"` → 撤销这一顿，额度回补 + 库存回滚，状态回到「待吃」

响应里的 `status` 用 `taken | snoozed | skipped`（入参用 `snooze`），**两处拼写不一致是有意为之**，
详见 `mock/index.js` 里 `recordConfirm` 的注释，改之前先读。

## 小程序端切换到本地后端

`config/index.js` 把 `ENV` 改为 `'local'`：

```js
const ENV = 'local'   // 'dev' = mock 模式（默认）| 'local' = 本地 HTTP | 'test'/'prod' = 线上
```

开发者工具 → 详情 → 本地设置 → 勾选**「不校验合法域名」**（`http://127.0.0.1` 本就在白名单，勾上保险）。

## 架构说明

```
backend/
  server.js      # HTTP 服务器：路由分发 + {code,data,message} 包格式 + /health
  smoke-http.js  # 联调自检（起临时实例打真实 HTTP 请求）
  data/          # 持久化目录（gitignore；db.json 一个文件装全库）
```

核心思路：`mock/index.js` 的 44 个 handler 本来就是 `(data, params) => 结果` 的纯函数，
对环境的唯一依赖是 `wx.getStorageSync / setStorageSync / removeStorageSync`。
`server.js` 在加载 mock 前把这三个 API 替换为 **JSON 文件原子读写**（先写 `.tmp` 再 rename，
进程被杀不会留下半个 JSON），mock 引擎即成为真后端。

### 包格式（与 `utils/request.js` 解包约定逐字对齐）

| 场景 | HTTP | 响应体 | 小程序端行为 |
| --- | --- | --- | --- |
| 成功 | 200 | `{code:0, data:<负载>, message:'ok'}` | `resolve(data)` |
| 业务失败（handler throw） | 200 | `{code:1, data:null, message:'文案'}` | toast 文案 |
| 未登记路由 | 404 | `{code:404, message:'接口不存在'}` | toast |
| 登录过期（预留） | 401 | `{code:401}` | 自动重登 + 重试一次 |

## 与 mock 模式的差异清单

| 维度 | mock（dev） | 本地后端（local） |
| --- | --- | --- |
| 传输 | 进程内函数调用 | 真实 HTTP（wx.request 全链路） |
| 持久化 | 本机小程序 storage | `backend/data/db.json` 文件 |
| 请求层 | 不走 `buildUrl` / 不带 Authorization 头 | 全走（含 401 重登重试链路） |
| 业务口径 | —— **完全相同（同一份代码）** —— | —— |

## 已知边界（演示阶段刻意简化）

- **鉴权未强制**：收到的 `Authorization` 头不校验（演示角色按 `storage.role` 判定）。
  正式版应在 server.js 加中间件校验 token 并对未授权返回 401——request.js 的重登链路已就绪。
- **一键删除不落盘**：mock 层约定 `erasedAt` 后停止落盘（演示环境重启回种子数据），后端继承了该行为。
- **并发写**：单实例单进程，写有 200ms debounce + 请求后强制 flush，单机演示足够；
  多实例部署需换成共享存储（云开发数据库或云函数）。
- **云函数定时任务**：漏服扫描 / 推送 / 额度重置仍以 `cloudfunctions/` 为准
  （`npm run cloud:install` 装依赖后部署），本服务不含定时器。

## 线上部署的迁移路径

`local` 环境验证通过后，把 `test` / `prod` 的 `apiBaseUrl` 指向真实部署地址即可。
业务代码零改动——这正是"handler 纯函数"架构的回报。
