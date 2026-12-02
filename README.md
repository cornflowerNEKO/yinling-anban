# 银龄安伴 · Yinling Anban

微信小程序：**老人用药提醒 + 子女远程守护**。老人端只做三件事：按时吃药、按一下就能问、看不清就听语音；子女端负责建档、排用药计划、远程提醒和授权管理。

> 这是清理后的公开版本：**不包含任何真实 AppID、云环境 ID、API Key、AppSecret 或用户数据**。运行前请替换成你自己的配置。

## 功能

- 子女端：家人档案、药品与库存、用药计划、今日进度、通知、授权管理。
- 老人端：大字今日用药、已吃/撤销、按住说话问药、拍照识药、语音播报。
- 三套后端形态共用同一套业务规则：`mock/`（小程序内演示）、`backend/`（本地 HTTP）、`cloud/`（云函数）。
- 未配置 AI 时自动回落演示数据，并在页面明确标注，不伪造识别结果。

## 目录

```
app.js / app.json / app.wxss      小程序入口
pages/                            老人端 elder/、子女端 family/、登录 consent/、首页 index/、我的 mine/
components/                       适老化组件
utils/                            request / auth / storage / currentElder / photoSize / tts / unread / subscribe
config/                           区域、页面与接口常量
mock/                             小程序内演示后端（零依赖，可离线跑通全流程）
backend/                          本地 HTTP 后端（Node 原生 http，无框架；仅供开发调试）
cloud/                            云函数业务层
cloudfunctions/                   5 个云函数入口 + 定时任务
tools/                            门禁、构建、部署与演示脚本
```

## 快速开始

### 1) 小程序端（默认 mock，无需密钥）

1. 微信开发者工具 →「导入项目」→ 选择本仓库根目录。
2. AppID 填你自己的；仓库里的 `wx0000000000000000` 只是示例值。
3. 直接编译即可。默认走 `mock/`，不配任何密钥也能点通全流程。

### 2) 本地后端（需要真 AI 时）

```bash
cp backend/ai-config.example.json backend/ai-config.json   # 填自己的 baseUrl / apiKey / model
npm run server        # 本机 127.0.0.1:3000
npm run server:lan    # 局域网，真机调试用
```

> `backend/` 是本地开发/演示后端，**鉴权未强制，不要直接暴露到公网**。生产请使用 `cloud/` + 云函数。

### 3) 云开发部署

1. 复制密钥模板并填写自己的值：

```bash
cp .secrets.example.json .secrets.json
# 填 wxAppId / wxAppSecret / sessionSecret；AI Key 可选
```

2. 把以下文件里的示例值替换成你自己的：

| 文件 | 字段 |
|---|---|
| `project.config.json` | `appid`（`wx0000000000000000`） |
| `cloudbaserc.json` | `envId` / `TCB_ENV`（`your-cloud-env-id`） |
| `config/index.js` | `prod.apiBaseUrl`（`https://your-cloud-env-id.service.tcloudbase.com`） |

3. 构建并部署：

```bash
node tools/build-cloud-function.js    # 生成 cloudfunctions/api/lib（该目录不入库）
npx tcb fn deploy --all --force
```

完整步骤见 [部署说明.md](部署说明.md)。

## 密钥与数据

- **绝不入库**：`.secrets.json`、`backend/ai-config.json`、`backend/data/`、`project.private.config.json`、`cloudfunctions/api/lib/`、`node_modules/`、各类缓存与日志。
- 云函数运行时从云库 `_secrets/_singleton` 读取密钥；也可以用环境变量 `SESSION_SECRET` / `WX_APPID` / `WX_APPSECRET` / `ADMIN_USER_IDS` 覆盖。
- AppSecret、sessionSecret、AI Key 只写在本机配置文件或云库，不要写进 `cloudbaserc.json`、源码或文档。
- 仓库不包含真实用户数据；`backend/data/db.json` 是本地运行时文件，已被 gitignore。

## 测试

需要 Node.js 18+ 与 Python 3（结构检查脚本使用）。

```bash
npm run verify     # 六道门禁，约 3 分钟
```

也可以单独跑：

| 命令 | 作用 |
|---|---|
| `node tools/page-smoke.js` | 页面行为 |
| `node cloud/handlers.test.js` | 云端 handler + 两层一致性对拍 |
| `node tools/smoke-test.js` | 静态结构与文案口径 |
| `python tools/check-structure.py` | 依赖图 / 断言完整性 |
| `node tools/metrics-recompute.js` | 指标复算 |
| `node tools/check-upload-pack.js` | 上传包卫生（无凭据 / 无后端源码 / 无临时产物） |

## 安全

- 发现安全问题请走 GitHub Security Advisories，不要开公开 issue。
- 部署前务必确认 `.secrets.json`、`backend/ai-config.json`、`backend/data/` 不在提交里。
- `backend/dashboard.html` 是本地开发面板，默认没有鉴权，不要随本地后端一起暴露到公网。

## License

MIT，见 [LICENSE](LICENSE)。
