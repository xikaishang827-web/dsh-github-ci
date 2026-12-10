# GitHub 云端 CI

把「平板 → GitHub Actions → PC 自托管 runner」这套方案的**遥控器**收成一个工具：`github_ci`；另附一个 `preview_document`，把文档渲染成 PNG 落进工作区，供侧边栏直接预览。

除了 `dispatch`（发起一次已有的工作流运行），其余动作全是只读 GET：不取消、不重跑、不改仓库内容。

## 动作

| action | 作用 | 主要参数 |
|---|---|---|
| `status` | 一次看全：仓库默认分支与最后 push、runner 在线情况、每个工作流最新一次运行、Pages 地址 | — |
| `runs` | 最近的运行列表 | `workflow`（如 `ci.yml`）、`branch`、`count`（1–30，默认 10） |
| `run` | 某次运行的任务清单、失败步骤、所在 runner | `run_id` |
| `logs` | 任务日志：失败时自动聚焦失败步骤那一段 | `run_id`、`job_id`（省略时取第一个失败任务）、`tail_lines`（10–400，默认 80） |
| `runners` | 自托管 runner 列表与在线状态 | — |
| `workflows` | 已注册的工作流文件与启用状态 | — |
| `pages` | Pages 部署地址与构建方式 | — |
| `repo` | 仓库元数据 | — |
| `dispatch` | **发起一次工作流**，通常用来把活丢给 PC runner；发起后自动等待并返回新运行 id | `workflow`（如 `pc-render.yml`）、`ref`（默认 `main`）、`inputs`（`key=value` 数组） |

`repo` 参数可临时指定 `owner/name`，默认是配置里的仓库。

`logs` 的取法：整份日志是纯文本；若日志里有 `##[error]`，返回「该错误所在步骤」的输出段（从最近的 `##[group]` 到最后一个错误行），否则返回尾部若干行。时间戳与 ANSI 颜色码会被去掉，失败输出里通常能直接看到 ruff / pytest 的具体报错。

## pc_run（直连 PC 执行）

`pc_run(cmd, shell?, cwd?, timeout_ms?)` 调用 PC 上的常驻桥（`C:\dsh-bridge\bridge.js`），把一条命令丢过去执行并拿回 stdout/stderr/退出码。

| 项 | 数值 |
|---|---|
| 往返 | **约 0.1–1.4 秒**（powershell 冷启动约 0.9 s，python 约 0.1 s） |
| 对比 runner | 同样的事走 Actions 要 **20–30 秒** |
| 鉴权 | 请求头 `x-bridge-token`，token 存在 `C:\dsh-bridge\token.txt` 与平板的 `$DSH_HOME/bridge.json` |

端点配置按 `config.bridgeUrl/bridgeToken` → 环境变量 `DSH_BRIDGE_URL/DSH_BRIDGE_TOKEN` → `$DSH_HOME/bridge.json` 的顺序解析。桥的安装/自启由 `pc-bridge-install.yml` 完成（Startup 文件夹 + WMI 启动，不需要管理员）；PC 换了 IP 就重跑它并更新 `bridge.json`。

安全边界：桥只监听局域网，`/run` 全部要 token；`/health` 不需要。它等于把 PC 的命令行暴露给持有 token 的人——token 泄露等于 PC 沦陷，别往公开仓库写。

## run-task（一次性远程任务）

仓库里的 `.github/workflows/run-task.yml`：`dispatch` 时给 `task` + `shell`（powershell/cmd/python）+ 可选 `checkout`，命令输出进日志，产物放进 `$env:OUT` 由 artifact 上传。适合"偶发、要干净环境、要留记录"的活；日常小命令用 `pc_run` 更快。

## preview_document（侧边栏预览）

`preview_document(input, as?, pages?, dpi?, out_dir?)` 让文档在**右侧预览栏**里一点就开。两种模式：

| `as` | 做什么 | 什么时候用 |
|---|---|---|
| `images`（默认） | 调设备上的 LibreOffice 把 docx/pptx/xlsx/pdf/odt/ods/odp 渲成**一页一个 PNG**，写进 `previews/` | 要精确版式、要逐页看、要贴进对话 |
| `document` | 不渲染，直接把**原文件**作为交付项列出 | 要快速看一眼，交给侧边栏按扩展名自己渲染（它原生支持 office/pdf/excel/image/markdown） |

两种模式都会把结果登记成**交付项**（`deliverables/presented` 会话事件），所以对话里会出现可直接点开的条目，侧边栏预览栏随即打开，不用去文件树里翻。

- 源文件不修改；`pages` 省略即全部页；`images` 模式超过 30 页或 32 MB 会拒绝，按 `pages` 分批。
- **渲染结果带缓存**：`out_dir/.preview-manifest.json` 记下源文件版本、DPI 与页选择；同样的请求第二次直接返回已有 PNG（`cached`），不再调 LibreOffice。要重渲加 `force=true`。
- 结果里带 `elapsed_ms`，可以直接看出这次是渲染还是命中缓存。
- 缺字体会写进结果（`missing fonts: …`），这正是需要 PC 渲染兜底的情形。

## 凭据

按以下顺序取 token，取到即用：

1. 插件配置里的 `token`
2. 环境变量 `GITHUB_TOKEN` 或 `GH_TOKEN`
3. 文件 `gh_token`：先 `/data/storage/el2/base/haps/entry/files/gh_token`，再 `.../haps/tablet/files/gh_token`

fine-grained token 需要：`Actions: read`、`Metadata: read`、`Pages: read`；查 runner 还要 `Administration: read`。缺权限时 `runners` 会明确报 403，`status` 会把失败原因写进 `problems` 行。

## 实现说明

- 网络层用 `node:https`，**不用全局 `fetch`**：端侧 Node 关闭了 WebAssembly（`--expose_wasm` 被冲突标志关掉），undici 在内联 llhttp 的 WASM 时直接抛 `WebAssembly is not defined`。
- 重定向最多 6 跳；跨主机跳转时自动去掉 `authorization`（GitHub 日志接口会 302 到签名地址）。
- `status` 用 `Promise.allSettled` 并发 4 个请求，单项失败不影响其余结果。

## 运行位置约定（PC 本地优先）

插件同时往系统提示里注入一段固定约定，新会话不必靠记忆：

1. 能在这台平板本地做的（读写工作区、node/python 脚本、git、查流水线状态）→ **本地优先**；
2. 需要重依赖（pytest/ruff/Playwright/Postgres/Office 渲染）、Windows 专有步骤、长驻进程 → **PC 自托管 runner**（`LAPTOP-AGPTC0BM`，`self-hosted, Windows, X64`，对应 `pc-*.yml`）；
3. 需要平台隔离、版本矩阵、服务容器、发布 Pages → **云端 Actions**（`ubuntu-latest`）；
4. 用户要求"在 PC 上跑"时：push 后用 `dispatch` 发起对应 `pc-*.yml`，再用 `runs` / `logs` 回读，不用人去网页手点。

已实测闭环（2026-12-09）：`dispatch pc-specs.yml` → PC runner 执行 → `logs` 读回「Intel Ultra 7 251HX / 18 线程 / 15.4 GB」。

## 安装

发布通道二选一（端侧安装器只接受 npm 包名或 GitHub 仓库，不接受本地目录）：

```bash
# GitHub
pnpm add github.com/xikaishang827-web/dsh-github-ci
# 或在「设置 → 插件」填 https://github.com/xikaishang827-web/dsh-github-ci
```

装好后需要重启 DSHM 应用才挂载生效。

## 已知限制

- `status` 的"每个工作流最新一次"来自最近 20 条运行，冷门工作流可能不在其中；需要完整历史就调 `runs` 指定 `workflow`。
- 单次日志超过 200 万字符会被截断并标注；失败段超过 120 行只保留最后 120 行。
- 只有 `dispatch` 会改变状态；没有 re-run、cancel、编辑工作流的能力。
- `dispatch` 需要 token 具备 `Actions: write`；只会发起**已存在**的工作流，不会创建或修改 `.github/workflows`。
- `preview_document` 的 `images` 模式依赖 profile 里的 `officeKit`；缺它时直接报错，不会退回外部 soffice。`document` 模式不依赖它。
