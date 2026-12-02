#!/usr/bin/env bash
# 发布脚本：构建 npm 包并创建 GitHub Release，上传 tarball
# 用法: ./scripts/release.sh <version> [prerelease]
# 示例:
#   ./scripts/release.sh 0.2.0              # 发布正式版
#   ./scripts/release.sh 0.2.0-beta.1 true  # 发布预发布版

set -euo pipefail

VERSION="${1:?请指定版本号，例如: $0 0.2.0}"
PRERELEASE="${2:-false}"
PKG_NAME="kisearch"
TARBALL="${PKG_NAME}-${VERSION}.tgz"
REPO="HACK-WU/kisearch"

# 取件客户端（同仓子包 ki-client）：源码同仓、发布物独立 —— 有自己的版本号与依赖，
# 不进主包 tarball。附件名**固定为 ki-client.tgz**（不带版本），这样 README 里可以写
# releases/latest/download/ki-client.tgz 这类稳定地址；实际版本看包内 version（ki-client --version）。
CLIENT_DIR="ki-client"
CLIENT_TARBALL="ki-client.tgz"

echo "==> 发布版本: ${VERSION}"

# 1. 确认版本号与 package.json 一致
PKG_VERSION=$(node -p "require('./package.json').version")
if [ "$PKG_VERSION" != "$VERSION" ]; then
  echo "错误: package.json 版本为 ${PKG_VERSION}，与指定版本 ${VERSION} 不一致"
  echo "请先运行: npm version ${VERSION} --no-git-tag-version"
  exit 1
fi

# 2. 确认工作区干净（无未提交的变更）
if ! git diff-index --quiet HEAD --; then
  echo "错误: 工作区有未提交的变更，请先提交或暂存"
  git status --short
  exit 1
fi

# 3. 确认关键文件存在
echo "==> 检查关键文件..."
for f in bin/ki.mjs src/mcp-server.ts README.md package.json "${CLIENT_DIR}/package.json"; do
  if [ ! -f "$f" ]; then
    echo "错误: 关键文件 $f 不存在"
    exit 1
  fi
done
echo "  ✅ 关键文件检查通过"

# 4. 安装依赖并构建运行时产物
echo "==> 安装根目录依赖..."
npm ci --ignore-scripts

echo "==> 构建 zvec-engine..."
npm run build:zvec-engine

echo "==> 安装 Web 依赖..."
npm --prefix web ci --ignore-scripts

echo "==> 构建 Web 前端..."
npm --prefix web run build

echo "==> 安装并构建 ki-client..."
# 子包刻意不提交 package-lock.json（依赖只有 yaml）：
#   · 用 install 而非 ci；
#   · 加 --no-package-lock，避免发布机上凭空多出一个未跟踪文件
npm --prefix "${CLIENT_DIR}" install --no-package-lock --no-audit --no-fund
npm --prefix "${CLIENT_DIR}" run build

for f in dist/zvec-engine/index.js web/dist/index.html "${CLIENT_DIR}/dist/cli.js"; do
  if [ ! -f "$f" ]; then
    echo "错误: 构建产物 $f 不存在"
    exit 1
  fi
done

# 「存在」不等于「同步」：tsc 只按当前 src 重写产物，但若构建被跳过（手工 npm pack、
# 复用上次的 dist），tarball 里就会带上一份与 src 不符的引擎 —— 安装端运行时从
# dist/zvec-engine 加载，表现为「代码是新的、行为是旧的」，且不报任何错（用户实测踩过）。
# 发布是最后一道闸门，这里把「存在性校验」升级为「不旧于源码」。
#
# 基准取产物目录内**最新**的 mtime，而不是单看 index.js：tsc 逐文件写入，
# 同一轮构建内 index.js 可能比 worker.js 早十几毫秒，用入口作基准会假报陈旧。
NEWEST_DIST=$(find dist/zvec-engine -name '*.js' -type f -printf '%T@\n' | sort -rn | head -1)
if [ -z "$NEWEST_DIST" ]; then
  echo "错误: dist/zvec-engine 下没有任何 .js 产物"
  exit 1
fi
STALE_SRC=$(find src/zvec-engine -name '*.ts' -type f -newermt "@${NEWEST_DIST}" -print)
if [ -n "$STALE_SRC" ]; then
  echo "错误: dist/zvec-engine 陈旧于 src/zvec-engine，拒绝发布"
  echo "      以下源码比最新产物新（产物可能是上次构建的残留）："
  echo "${STALE_SRC}" | sed 's/^/        /'
  echo "      请先执行: npm run build:zvec-engine"
  exit 1
fi
echo "  ✅ 构建产物检查通过（存在且不旧于源码）"

# 5. 运行测试
echo "==> 运行测试..."
if ! npm test 2>&1 | tail -3; then
  echo "错误: 测试未通过，拒绝发布"
  exit 1
fi
if ! npm run test:zvec-engine; then
  echo "错误: zvec-engine 测试未通过，拒绝发布"
  exit 1
fi
# 客户端坏了不该被主包带出去：它自己的 test 脚本会先 build 再跑 node --test
if ! npm --prefix "${CLIENT_DIR}" test; then
  echo "错误: ki-client 测试未通过，拒绝发布"
  exit 1
fi
echo "  ✅ 测试通过"

# 6. 打包（npm pack 根据 package.json files 字段打包）
echo "==> 打包 ${TARBALL}..."
npm pack

if [ ! -f "${TARBALL}" ]; then
  echo "错误: 打包文件 ${TARBALL} 未生成"
  exit 1
fi

echo "==> 打包 ${CLIENT_TARBALL}（ki-client）..."
CLIENT_VERSION=$(node -p "require('./${CLIENT_DIR}/package.json').version")
rm -f "${CLIENT_TARBALL}" "ki-client-${CLIENT_VERSION}.tgz"
# 子 shell 进子包：npm pack 按它的 files 白名单收 dist/，产物指回仓库根
( cd "${CLIENT_DIR}" && npm pack --pack-destination .. >/dev/null )
mv -f "ki-client-${CLIENT_VERSION}.tgz" "${CLIENT_TARBALL}"

if [ ! -f "${CLIENT_TARBALL}" ]; then
  echo "错误: 打包文件 ${CLIENT_TARBALL} 未生成"
  exit 1
fi
# 包内必须有可执行入口，否则装出来是个空壳
# ⚠️ 不要写成 `tar -tzf ... | grep -q`：grep -q 命中即退出会让 tar 收到 SIGPIPE（exit 141），
#    在 `set -o pipefail` 下整条管道变失败、`!` 取反后反而报「缺少 cli.js」。
#    先把清单落到变量，再在 shell 里做匹配，避免 SIGPIPE 污染退出码。
CLIENT_FILES=$(tar -tzf "${CLIENT_TARBALL}")
if [[ "${CLIENT_FILES}" != *"package/dist/cli.js"* ]]; then
  echo "错误: ${CLIENT_TARBALL} 内缺少 dist/cli.js"
  exit 1
fi

echo "==> 打包内容:"
tar -tzf "${TARBALL}" | head -20 || true
echo "  ... (共 $(tar -tzf "${TARBALL}" | wc -l | tr -d ' ') 个文件)"
echo "==> 打包文件大小: $(du -h ${TARBALL} | cut -f1)"
echo "==> ki-client v${CLIENT_VERSION}: $(du -h ${CLIENT_TARBALL} | cut -f1)（$(tar -tzf "${CLIENT_TARBALL}" | wc -l | tr -d ' ') 个文件）"

# 7. 创建/覆盖 git tag
TAG="v${VERSION}"
if git tag -l "$TAG" | grep -q "$TAG"; then
  echo "==> tag ${TAG} 已存在，覆盖..."
  git tag -d "$TAG"
  git push origin ":refs/tags/${TAG}" 2>/dev/null || true
fi
echo "==> 创建 tag: ${TAG}"
git tag --no-sign "$TAG" -m "Release ${TAG}"

# 8. 推送 tag
echo "==> 推送 tag 到远程..."
git push origin "$TAG" --force

# 9. 创建 GitHub Release 并上传 tarball
# ⚠️ 下面「本次更新」的条目是手写的：发版前按本次实际改动替换，脚本不会自动生成
PREV_TAG=$(git describe --tags --abbrev=0 HEAD^ 2>/dev/null || echo "首个版本")
RELEASE_NOTES="## 📦 ${PKG_NAME} ${TAG}

\`ki mcp\` 启动 MCP Server，暴露全部 MCP 工具（检索 / 读取 / 写入 / 组织与删除 / Scope·Tag·事件·规则管理），
清单见 docs/mcp-tools.md。

### 本次更新（${PREV_TAG} → ${TAG}）

**知识治理（新增）**
- 文档分类 / 事件 / 回收站 / 参考文档四件套：分类决定何时消失、阶段决定何时可检索
- 事件贯穿 AI 分析（源码只读分析、按类型分视角、断点续跑）、追问补丁、人工校正与阶段流转
- 删组与删文档统一落回收站，支持整组恢复、正文快照查看与附件保留

**AI 规则（新增）**
- Scope 级 AI 规则内核：规则接入检索 / 问答 / 查找，管理页可增删改与导入导出
- MCP 新增 \`ki_rule_list\` / \`ki_rule_add\` / \`ki_rule_delete\`：规则默认不回传，10 分钟兜底注入一次

**知识地图与取件（新增）**
- 图集整包上传 / 卸载 / 浏览，主库与图集库一一对应（\`<主库>-atlas\`）
- 新增同仓子包 \`ki-client\`（v${CLIENT_VERSION}）：远端取件 / 上传 / 目录同步候选 / 图集上传与 \`atlas get\`
- 对外 MCP 面移除 \`ki_get_image\`，取件统一走 \`ki-client\`（MCP 客户端不渲染 image content）

**MCP 工具（13 → 23）**
- 读：\`ki_view_list\` / \`ki_lifecycle_list\` / \`ki_event_list\` / \`ki_event_type_list\` / \`ki_event_get\` / \`ki_ask\` / \`ki_recall\` / \`ki_rule_list\`
- 写：\`ki_event_create\` / \`ki_event_edit\` / \`ki_event_delete\` / \`ki_rule_add\` / \`ki_rule_delete\`
- \`ki_recall\` 开工前预取、\`ki_ask\` 无状态问答（可 \`context_id\` 追问）；两者默认不回传规则

**CLI（新增命令）**
- \`ki view\`（知识视图）、\`ki user\`（登录账号）、\`ki assets\`（附件 gc）、\`ki log\`（任务诊断）、\`ki atlas\`（图集）

**Web**
- 知识治理三页（分类 / 事件 / 回收站）、AI 设置页、用户管理页与个人中心
- 对话支持上传图片、引用整篇文档、只读查看源码；生图中禁止切换 scope
- 事件列表未读红点、按条已读与可跳转提示带

**检索（不兼容变更）**
- 重做打分：多库改「语义相似度 + 字面分 ÷ 100」绝对量，单库改字面加权 RRF；\`threshold\` 上限 0.2 → 1
- 库名不存在不再静默返回空结果（单库 fail-loud、多库进 skipped）

**导入（不兼容变更）**
- 根散文件改落保留键 \`__root__\`，与同名目录解耦（原先会静默丢文档）
- 目录同步清理补齐 CLI 与远端通道（\`ki-client upload-dir --prune\` 只列不删）

**账号与权限（不兼容变更）**
- 用户管理页 v2：账号有效期、按账号 MCP Token（owner / label / 上限）、只读 Token 不再能写 \`/api\`

**其他修复**
- 视图 / 多库：\`group_list\` 与 \`tag_list\` 只查首个成员库、对话只读工具在视图下不可用、视图写路径写错库
- 检索与向量：删文档遗留可召回向量、FTS-only→dense 残留旧全文索引、引擎空闲不退出占锁
- 数据源同步覆盖不再抹掉分类 / 事件绑定 / 自定义 tag；复用托管 clone 前先 fetch
- Windows：daemon 命名管道启动、子进程弹控制台窗口、测试与 tar 备份

### 安装

\`\`\`bash
# 主包（CLI + Web + MCP）
npm install -g https://github.com/${REPO}/releases/download/${TAG}/${TARBALL}

# 取件客户端（可选，ki-client v${CLIENT_VERSION}）
npm install -g https://github.com/${REPO}/releases/download/${TAG}/${CLIENT_TARBALL}
\`\`\`"

if command -v gh &>/dev/null && gh auth status &>/dev/null 2>&1; then
  # 如果 Release 已存在，先删除再重建
  if gh release view "$TAG" &>/dev/null 2>&1; then
    echo "==> Release ${TAG} 已存在，删除旧版本..."
    gh release delete "$TAG" --yes --cleanup-tag 2>/dev/null || true
    # 重新创建 tag（被 gh 删掉了）
    git tag --no-sign --force "$TAG" -m "Release ${TAG}"
    git push origin "$TAG" --force
  fi

  echo "==> 创建 GitHub Release ${TAG}..."
  if [ "$PRERELEASE" = "true" ]; then
    gh release create "$TAG" "${TARBALL}" "${CLIENT_TARBALL}" \
      --title "${TAG}" \
      --notes "${RELEASE_NOTES}" \
      --prerelease
  else
    gh release create "$TAG" "${TARBALL}" "${CLIENT_TARBALL}" \
      --title "${TAG}" \
      --notes "${RELEASE_NOTES}"
  fi
  echo ""
  echo "==> ✅ 发布完成!"
  echo ""
  echo "==> 安装命令:"
  echo "    主包:   npm install -g https://github.com/${REPO}/releases/download/${TAG}/${TARBALL}"
  echo "    客户端: npm install -g https://github.com/${REPO}/releases/download/${TAG}/${CLIENT_TARBALL}"
else
  echo ""
  echo "==> ⚠️  gh CLI 未认证，请手动创建 Release："
  echo ""
  echo "    1. 在 GitHub 上创建 Release: https://github.com/${REPO}/releases/new"
  echo "    2. Tag: ${TAG}"
  echo "    3. 上传文件: ${TARBALL} 与 ${CLIENT_TARBALL}（两个都要传）"
  echo "    4. 或者运行以下命令（需要先 gh auth login）："
  echo ""
  echo "    gh release create ${TAG} ${TARBALL} ${CLIENT_TARBALL} --title '${TAG}' --notes '${RELEASE_NOTES}'"
  echo ""
  echo "    打包文件已保存在: ${TARBALL} / ${CLIENT_TARBALL}"
  echo ""
  echo "==> 安装命令:"
  echo "    主包:   npm install -g https://github.com/${REPO}/releases/download/${TAG}/${TARBALL}"
  echo "    客户端: npm install -g https://github.com/${REPO}/releases/download/${TAG}/${CLIENT_TARBALL}"
fi

# 10. 提示清理
echo ""
echo "==> 发布完成后可手动清理: rm -f ${TARBALL} ${CLIENT_TARBALL}"
