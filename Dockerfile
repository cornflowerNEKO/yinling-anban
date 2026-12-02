# 银龄安伴 · 云托管镜像
#
# 构建上下文 = 仓库根目录（因为 cloud/ 依赖 mock/ config/ authz/ backend/ai.js）。
# 在微信云托管控制台创建服务时选择「Dockerfile 构建」，指向本文件即可。
#
# 镜像里**刻意不包含** backend/ai-config.json（含明文 apiKey）与 backend/data
# （本地 db.json）。AI key 由云托管的环境变量注入，见 cloud/README.md。

FROM node:22-slim

WORKDIR /app

# 运行 cloud/server.js 所需的目录。逐目录列出而不是 COPY . .，
# 是为了让「镜像里有哪些东西」一眼可审计，避免误把本地数据/密钥带进去。
COPY config ./config
COPY mock ./mock
COPY authz ./authz
COPY cloud ./cloud
# 只复制 ai.js 本体，不带同目录的 ai-config.json（密钥走环境变量）
COPY backend/ai.js ./backend/ai.js

# 依赖在云端安装（云托管推荐方式，镜像更小、构建可复现）
RUN cd cloud && npm install --omit=dev --no-audit --no-fund

# 云托管要求监听平台注入的 PORT，且必须绑 0.0.0.0
ENV NODE_ENV=production
# 业务环境固定为 prod：它决定 config.AUTHZ.ENFORCE（鉴权开关）——
# 与具体环境 ID 无关，所有云托管部署都应该是 prod，所以直接写死在这里，
# 避免「部署时忘了配环境变量 = 不带鉴权上线」。
# 云开发环境 ID 不在这里写死：由 cloud/db.js 从容器环境自动探测。
ENV APP_ENV=prod
ENV PORT=80
ENV HOST=0.0.0.0
EXPOSE 80

CMD ["node", "cloud/server.js"]
