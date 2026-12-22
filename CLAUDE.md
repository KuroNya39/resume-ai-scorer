# CLAUDE.md

本文件给 Claude Code 提供在本仓库工作的指引。
改界面先读 `docs/design-system.md`，改 README 先读 `docs/readme-style.md`。

## 项目概览

Electron 桌面应用「简历 AI 评分助手」：添加简历文件 → 按目标岗位 JD 由 AI 评分 → 导出 Excel（可选邮件发送）。
一个文件 = 一位候选人；每批一个目标岗位，只用软件内的文件 JD。

## 目录与模块

```
electron/main.mjs         ← 主进程入口（应用生命周期）
electron/util.mjs         ← 路径 / 日志 / 工具
electron/state.mjs        ← 全部可变状态 + setter
electron/config.mjs       ← 配置与岗位存储（首次启动从旧版工具迁移）
electron/window.mjs       ← 窗口创建 + 进度推送
electron/archive.mjs      ← 历史归档读写 / .run-meta.json
electron/resume-importer.mjs ← 简历文件解析（PDF / DOCX / DOC / TXT / MD / 图片 OCR）
electron/resume-store.mjs ← 本次简历队列（内存态：添加 / 改名 / 删除 / 预览 / 解析进度）
electron/pipeline.mjs     ← 主流程编排（提取文字 → AI 评分 → 导出）
electron/runner.mjs       ← 导出子进程
electron/scoring.mjs      ← AI 评分（只走文件 JD + scoring-prompt-with-jd.md）
electron/score-comment.mjs ← 算分与评语校订（纯函数，不依赖 Electron）
electron/ipc.mjs          ← IPC handler
electron/candidate-index.mjs ← 候选人查询索引（JSONL，只追加）
electron/data-usage.mjs   ← 占用统计
electron/name-sort.mjs / pinyin.mjs ← 姓名排序与拼音搜索
electron/preload.js       ← Context bridge（electronAPI）
electron/renderer/        ← UI：index.html + 6 个 CSS（tokens / base / topbar / config / run / overlays，
                            按序 <link>，勿调换）+ 12 个 renderer-*.js（按序 <script src>，共享全局作用域）

scripts/export-candidates.mjs  ← Excel 导出（可选邮件）：数据转换 + 表格构建 + 交付
scripts/export-fields.mjs      ← 导出字段表 / 分组 / 样式 / 列宽（加列改这里）
scripts/export-education.mjs   ← 导出前教育经历修正与排序
scripts/resume-parse.mjs       ← 简历文本 → 教育 / 工作经历（纯函数）
scripts/send-candidates-email.mjs ← 邮件发送（nodemailer）
scripts/format-comment.mjs     ← 评语排版 + 强调渲染（界面 HTML 加粗/上色、Excel 富文本上色，唯一实现）
scripts/score-tiers.mjs        ← 档位阈值（唯一数据源：5 星 91+ / 4 星 81+ / 3 星 61+ 通过线 …）
scripts/degree.mjs             ← 学历词表（唯一数据源）
scripts/scored-candidate.mjs   ← 评分结果 → 展示行的唯一映射
scripts/process-icon.mjs / make-ico.mjs ← 图标处理
build.mjs                      ← 打包流水线（图标 → electron-builder → NSIS → release）
```

> `score-tiers` / `degree` 等跨进程共享常量放在 `scripts/`：打包后 `scripts/` 在 `app.asar.unpacked`，
> 主进程 spawn 的子进程只能 import 同目录模块，够不到 `electron/`；主进程可用 `../scripts/` 引。
>
> 配置与岗位描述存用户数据目录 `%AppData%\resume-ai-scorer\`（`api-config.json`、`jd-descriptions\*.txt`、
> `candidate-index.jsonl`）。首次启动若新目录还没有配置，自动从旧版 `%AppData%\web-access\web-access\`
> 复制 `api-config.json` 与 `jd-descriptions/*.txt`（只迁一次）。

## 核心流程（`electron/pipeline.mjs`）

1. **提取简历信息**：读取本次队列里解析成功的简历文本，写入输出目录的 `resume-candidates.json`
   （简历原件复制进 `originals/`），评分完成后临时文件会清理。
2. **AI 评分**：按目标岗位 JD 分批评分，写 `scored-candidates.json`；收尾时程序化算分 + 评语校正。
3. **导出**：子进程跑 `export-candidates.mjs`，产出 `candidates.xlsx`；可附带 SMTP 发信。

取消：主进程终止子进程，AI 请求共用一个 `AbortController`。重试：出错页的「重试」由渲染进程带
`retry: true` 进 `start-run`，按本轮失败步骤决定重跑哪一步。

### 简历导入（`resume-importer.mjs`）

- 支持格式：`.pdf`（文本层；扫描版渲染成图再 OCR）、`.docx`（mammoth）、`.doc`（word-extractor 尽力而为）、
  `.txt` / `.md`（UTF-8 → GBK 兜底）、图片 `.png/.jpg/.jpeg/.bmp/.webp`（tesseract.js `chi_sim`）。
- 不支持 HTML，也不支持粘贴文本。
- 添加即解析（异步），状态流转：解析中 → 解析成功 / 解析失败（附原因）。解析在内存队列里保存，重启不保留。
- 扫描版 PDF 最多取前 `MAX_OCR_PAGES` 页 OCR；OCR 用本地语言包 `ocr-lang/chi_sim.traineddata`，不联网。
- 同一路径重复添加跳过；文件夹递归收集支持格式的文件。
- 「开始评分」要求：设置已填全（API 地址 / Key / 模型）、已选目标岗位、列表里有解析成功的简历、没有「解析中」的。

### 评分与算分

- **批次与并发**：`BATCH_SIZE = 3`、`SCORE_CONCURRENCY = 5`，都在 `scoring.mjs`。每批最多重试 2 次；
  整批失败时拆成单人逐个重试，仍失败按 0 分兜底并记录。
- **岗位描述**：只读 `%AppData%\resume-ai-scorer\jd-descriptions\{岗位名}.txt`，提示词固定用
  `config/scoring-prompt-with-jd.md`（占位符 `{dimensions}`、`{screeningCriteria}`、`{resumeText}`）。
  没有按页面 JD 的分支，也没有 `scoring-prompt-chat.md`。
- 启动评分前主进程/界面会核对岗位描述（`inspectJobDescription`：过长/过短 `short`、缺失 `missing`），
  不通过时引导重新选岗位或补全岗位描述；评分中途发现缺 JD 会发 `jd-missing-request` 让用户处理。
- **响应解析**：`parseBatchScoreResponse()` 取第一段合法 JSON 数组；`callClaudeAPI()` 兼容 Anthropic 标准、
  thinking 块、OpenAI Chat 与裸响应，拼所有块后剥掉 `antml-thinking` 块再找 JSON；`max_tokens` 16000。
- **权威分数 = 程序化计算**：`computeScoreBreakdown()` 算
  `clamp(加权基础分 + 优先项达标加分 − 学历扣分 − 硬性项不达标扣分, 0, 100)` 作 `totalScore`，
  等级由 `scoreToRecommendation(totalScore)` 算、单列展示。细节见 `electron/score-comment.mjs` 顶部注释与
  `config/scoring-prompt-with-jd.md`：
  - 学历扣分：第一学历全日制本科及以上 0；大专及以下 / 非统招 / 非全日制 20；**判不出按 0**。
  - 硬性项不达标扣分与优先项达标加分共用 `tierStep` 档位表（0 项 0 / 1–2 项 5 / 3–4 项 10 / ≥5 项 15）。
  - 硬性/优先判定入口只有 `itemKind()`：名称明说硬性（`HARD_MARK_RE`）优先；其次名称里的优先字样
    （`PRIORITY_HINT_RE`）；最后才用 AI 的 tier。行首 `[硬性]` / `[优先]` 是档位标签，必须剥掉再判。
  - 数据来源两条路：优先读 AI 结构化字段 `dimensions` / `qualifications` / `education`，缺失时退回解析
    评语文本，再不行用 AI 的 `score`。降级路径必须保留。
  - 收尾 `patchScoreComment()` 把评语里手写的「学历硬性门槛扣分」「扣分合计」「优先项达标加分」
    「匹配度评分」校正成程序口径；对得上的不动，改完不追加任何说明行。
  - 「评语不完整」只在评分阶段处理：`scoreOneBatch` 收尾对缺节的人（`missingSectionLabels`）逐人补全重试。

### 展示与导出

- **评语排版唯一实现**：`scripts/format-comment.mjs`（`SECTION_LABELS` 是评语 4 节结构的唯一定义，
  解析侧 `score-comment.mjs` 也从这里 import）。界面 `commentHtml` 由主进程 `ipc.mjs` 的 `toDisplayRow()`
  现算、不入库；展示行只带 `commentHtml`、不带纯文本 `comment`。
- **评分结果 → 展示行唯一映射**：`scripts/scored-candidate.mjs` 的 `summarizeScoredCandidate()`。
- **Excel 字段**：见 `scripts/export-fields.mjs`；导出不含「活跃度」「求职状态」两列，简历没有的字段留空。
- **教育经历顺序**：最高学历在第一行、按时间由近到远；解析优先（`fillEducationFromResumeText`），
  卡片/文本补缺。
- **候选人索引**：评分收尾（`scoring.mjs` / `pipeline.mjs` finish）调 `appendCandidateIndex`，写
  `%AppData%\resume-ai-scorer\candidate-index.jsonl`（一行一条、只追加；不存简历全文与 geekId；按姓名归并）。
  查询走流式 readline，支持中文 / 拼音首字母 / 全拼；结果按人分组，组间 `compareNames`、组内按评分时间倒序。
- **历史批次**：每次新运行前把旧输出搬进 `output/archive/YYYYMMDD-HHMM/`（`hasBatchData()` 判定有没有真实数据）。
  历史记录里可打开批次详情（只读，与完成页同一套 `buildScoringResults` + `renderResultsInto`）、打开目录、
  删除、重新评分（`rescore-from-history` 恢复数据与 `.run-meta.json`，成功后写回原批次；
  输出目录的工作副本在 meta 里写 `rescoredFrom`，历史列表据此收起）。
- **教育/工作经历解析**：`scripts/resume-parse.mjs` 从通用简历文本识别教育、工作经历、在职时间、期望信息；
  `export-fields.mjs` 的 `parseExpectSection` 处理文本里的期望行。

### 基础设施

- **自动归档**：输出目录根部的当前批次文件在下次运行前搬进 `archive/<YYYYMMDD-HHMM>/`；`.run-meta.json` 读写统一走
  `archive.mjs` 的 `readRunMeta()` / `writeRunMeta()`。
- **姓名 / 岗位名排序**统一用 `compareNames`（`electron/name-sort.mjs`，`Intl.Collator('zh-Hans-CN', { numeric: true })`）。
- **目标岗位搜索**支持拼音：`electron/pinyin.mjs` 的 `pinyinSearchText()` 给每条岗位返回「原文 + 首字母串 + 全拼串」
  （`pinyin-pro` 必须 `separator: ''`），渲染进程做 `includes` 匹配。
- **数据占用统计**：`data-usage.mjs` 统计配置/索引/输出目录大小，清空数据走确认弹窗。
- **输入框右键菜单**：`edit-action` 通道，主进程走 `webContents` 编辑命令。

### 界面交互

- 标题 + 左上角 ⋮ 菜单（设置 / 历史记录 / 候选人查询）；无 Chrome 连接状态。
- 初始页：目标岗位下拉 + 岗位弹窗（选择 / 搜索 / 添加 / 编辑 / 删除）；简历拖拽区（整块可点选文件，
  也接受拖入文件或文件夹）；候选人列表（可改姓名、字数、解析状态、预览提取文本、删除）；「开始评分」。
- 添加即解析；OCR 期间显示「识别中」，列表更新走 `resume-list-update` 推送。
- 运行页两步「AI 评分 / 导出 Excel」+ 取消（后端进度步骤 1 准备简历不展示，`renderer-progress.js` 的
  `UI_STEP_OF` 把后端 2/3 映射到界面 1/2）；完成页统计（评分人数 / 通过人数 / 平均分 / 通过率）
  + 结果列表；出错页重试 / 返回。
- 历史记录与批次详情互切（`swapDialogs`）；Esc 链：菜单 → 简历预览 → 岗位/设置/历史等弹窗 → 批次详情 → 确认弹窗。
- 弹窗遮罩关闭走 `bindBackdropDismiss`，滚轮守卫走 `bindDialogWheelGuard`；焦点按 `dialogFocusStack` 管理。
- 滚动条悬停才出现的选择器在 `base.css` 与 `renderer-widgets.js`：`.job-picker-list, .results-list, .settings-body, .resume-list, .resume-preview-text`。

## 常用命令

```bash
npm install                  # 安装依赖
npm start                    # 运行应用（GUI）
npm run icon                 # 处理应用图标（圆角）
npm run make-ico             # 生成 build/icon.ico
npm run pack                 # 完整打包（图标 → electron-builder → NSIS → release）
npm run test:email           # 邮件模块测试
node --check electron/ipc.mjs  # 语法检查
```

## 版本号与发布

**build.mjs 不自动递增版本号**。打包前判断改动性质，手动改 `package.json` 的 `version`：

- **次版本（x.y.0）**：新增功能 / 明显增强 / 界面或流程变化
- **补丁位（x.y.z）**：修 bug / 微调 / 无用户可见变化的内部改动
- **主版本（x.0.0）**：重大不兼容 / 架构级重写

build.mjs 会校验：目标版本 tag 若已存在则拒绝打包。发布资产名 `Resume.AI.Scorer.Setup.X.Y.Z.exe` 与
`win-unpacked.zip`，README 下载表保持一致。Release note 手写友好风格：`## 更新内容（M月D日）` +
`### vX.Y.Z 更新内容` + 描述性 bullet（**要点**：说明），优先使用手写 `RELEASE_NOTES.md`。
同一天只保留当天最新一版 release，当天全部版本的更新内容合并进同一个 release。

## 开发约定

- 全部 ESM（`"type": "module"`，`.mjs`）；需要 Node.js 22+。
- 隐私红线：公开仓库 / 提交 / 文档不写真实姓名、学校、邮箱、公司域名；SMTP 密码不硬编码；
  不打印 `api-config.json` 里的凭据；提交不包含 `.workbuddy/`。
- 打包只从 Git Bash 跑，打包前先提交；打包前关闭运行中的程序。
- LICENSE：PolyForm Noncommercial 1.0.0（非商业使用，须保留版权声明）。
