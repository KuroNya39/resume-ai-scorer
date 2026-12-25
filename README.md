# 简历 AI 评分助手

一个帮你「按岗位要求筛简历」的桌面助手：把收到的简历文件丢进来，选好目标岗位，它会提取每份简历的文字，按岗位要求用 AI 评分，最后把所有结果整理成 Excel 表格（可选发送到邮箱）。

> AI 评分仅供参考，录用与否请以专业判断为准。

---

## 功能

- **简历导入**：拖拽或选择简历文件 / 文件夹，支持 PDF、Word（`.docx` / `.doc`）、TXT、Markdown 和图片
- **简历解析**：文本型 PDF、Word、TXT / Markdown 直接读取；扫描版 PDF 与图片自动 OCR 识别；解析后可预览提取的文本
- **AI 评分**：按目标岗位的岗位描述，给每份简历打出 0-100 的匹配分并写出评语
- **导出 Excel**：整理候选人信息、AI 评分与评语，生成 Excel 表格（可发送至邮箱）

---

## 使用前提

- Windows 电脑
- AI 服务地址（Anthropic 兼容格式，首次使用时配置一次即可）

---

## 安装

[![版本](https://img.shields.io/github/v/release/KuroNya39/resume-ai-scorer?label=%E7%89%88%E6%9C%AC&color=00c1c1)](https://github.com/KuroNya39/resume-ai-scorer/releases)
[![下载量](https://img.shields.io/github/downloads/KuroNya39/resume-ai-scorer/total?label=%E4%B8%8B%E8%BD%BD%E9%87%8F&color=00c1c1)](https://github.com/KuroNya39/resume-ai-scorer/releases)

从 [GitHub Releases 页面](https://github.com/KuroNya39/resume-ai-scorer/releases) 下载最新版本：

- **安装包（推荐）**：下载 `Resume.AI.Scorer.Setup.1.x.x.exe`，双击后按照提示完成安装
- **绿色版**：下载 `win-unpacked.zip`，解压后运行 `简历 AI 评分助手.exe`

---

## 快速开始

### 第 1 步：完成设置

点击「⋮」→「设置」，填写以下信息：

- **API 地址**：打开公司 AI API 系统，点击「我的 API Key」，选择 Anthropic 格式，复制并粘贴 API URL
- **API Key**：复制并粘贴个人 API Key
- **模型名称**：例如 `deepseek-v4-flash_DeepSeek`（也可填写系统内其他可用模型）
- **邮箱信息（可选）**：填写完整邮箱地址及邮箱密码，结果 Excel 会自动发送到你的邮箱。若邮箱开启了「三方客户端安全密码」功能，**须填写该密码，而非邮箱登录密码**

点击「保存」，出现绿色「设置已保存」提示即完成。

### 第 2 步：添加岗位

1. 点击「请选择岗位」→「添加新岗位」
2. **岗位名称**：填写岗位名（建议带上城市和薪资，便于区分），例如：
   ```
   AI大模型工程师 _ 深圳 30-50K
   ```
3. **岗位描述**：⚠️ **请勿直接粘贴岗位 JD**。将岗位 JD 连同以下提示词发送给任一聊天 AI（如 DeepSeek、Kimi、千问等），把岗位 JD 转换成软件需要的格式：

   ```text
   基于提供的岗位原始 JD 文本，完成以下两项提取任务。

   任务一：提取核心评估维度
   从 JD 中识别出最核心的 3 个评估维度，并为每个维度分配权重，三项权重之和须为 100%。严禁提取学历、证书等已包含在任职资格关键筛选项中的内容。

   任务二：提取任职资格关键筛选项
   从 JD 中提取出所有可量化的、客观的筛选条件，包括但不限于：学历、专业、工作经验年限、行业背景、专业技能/证书、其他强制性条件。严禁提取沟通能力、团队协作能力等软性素质。

   输出格式：
   核心评估维度及权重
   1. [评估维度名称]（[权重]%）：[具体要求]
   2. [评估维度名称]（[权重]%）：[具体要求]
   3. [评估维度名称]（[权重]%）：[具体要求]
   任职资格关键筛选项
   1. 学历要求：[具体要求]
   2. 经验要求：[具体要求]
   3. 行业/领域要求：[具体要求]
   4. 技能/证书要求：[具体要求]
   5. 其他硬性条件：[具体要求，如无则填“无”]
   ```

4. 将 AI 生成的内容复制并粘贴到「岗位描述」输入框中，点击「保存」。

### 第 3 步：添加简历

点击虚线区域选择简历文件，或把文件 / 文件夹拖到窗口里。

### 第 4 步：选择岗位并开始

1. 选择「目标岗位」
2. 点击「开始评分」

---

## 运行过程

整体流程为：① **AI 评分** → ② **导出 Excel**。

### 完成后

全部完成后会显示完成界面，你可以：

- **查看评分结果**：评分人数、通过人数、平均分、通过率与候选人 AI 分析
- **打开输出目录**：查看本批次的简历原件（`originals/`）和结果 Excel（`candidates.xlsx`）
- **重新开始**：返回软件主界面

### 分数档位

| 档位 | 分数区间 | 评分结果 |
|---|---|---|
| 五星 | 91-100 分 | 强烈推荐 |
| 四星 | 81-90 分 | 推荐 |
| 三星 | 61-80 分 | 可考虑 |
| 二星 | 31-60 分 | 暂不推荐 |
| 一星 | 0-30 分 | 暂不推荐 |

### 历史记录

点击「⋮」→「历史记录」，可对每个批次执行以下操作：

- **查看批次详情**：点击批次，查看该批次的评分结果
- **删除**：删除该批次本地数据
- **打开目录**：查看该批次的简历原件和结果 Excel
- **评分**：使用该批次的数据重新评分并写回原批次

### 候选人查询

点击「⋮」→「候选人查询」，可查询候选人的历史 AI 分析数据。

---

## 常见问题

### 1. 遇到任何问题，先试试重启

遇到任何问题，请先关闭本软件，重新启动再试。

### 2. 扫描版 PDF / 图片识别不准

OCR 识别准确度受扫描清晰度影响。可以先点击「预览」查看提取出的文本，确认内容完整后再开始评分；对识别明显失败的简历，建议换一份更清晰的版本。

### 3. AI 评分不准

- 确认岗位描述已按第 2 步提示词进行转换，请勿直接粘贴原始岗位 JD
- 岗位描述（核心评估维度及权重、任职资格关键筛选项）可根据实际情况自行调整
- 评分前选中正确岗位

### 4. AI 评分失败 / 全部 0 分

- 确认「⋮」→「设置」中 API 地址 / API Key / 模型名称填写完整
- 检查 API Key 是否失效、网络是否连通

### 5. 邮件收不到

- 确认邮箱填写无误
- 开启「三方客户端安全密码」的邮箱须填客户端安全密码
- 偶尔会进垃圾箱，去垃圾箱找找看

---

## 隐私与数据

- 候选人数据仅保存在本地，不上传到任何服务器
- AI 评分请求仅发送至你配置的 API 地址，不涉及第三方

---

## 给开发者的话

- **技术栈**：Electron + Node.js，PDF 用 `pdfjs-dist`，Word 用 `mammoth` / `word-extractor`，OCR 用 `tesseract.js`，Excel 用 `exceljs`
- **主要模块**：
  ```
  主进程（electron/）
    main.mjs                                   入口（生命周期）
    pipeline.mjs / scoring.mjs                 主流程编排、AI 评分与分批重试
    score-comment.mjs                          程序化算分与评语校正
    resume-importer.mjs / resume-store.mjs     简历文件解析、本次简历队列
    ipc.mjs / window.mjs / state.mjs           IPC 通道、窗口与运行时状态
    config.mjs / archive.mjs                   配置读写、历史批次归档
    candidate-index.mjs / pinyin.mjs / name-sort.mjs  候选人查询索引、拼音搜索与排序
    renderer/                                  界面（index.html + 6 个 CSS + 12 个 renderer-*.js，均按序引入）

  评分与导出（scripts/）
    export-candidates.mjs                      Excel 导出（含邮件发送）
    export-fields.mjs / export-education.mjs   字段表与样式（加列改这里）、教育经历修正
    format-comment.mjs / scored-candidate.mjs  评语排版、评分结果 → 列表行
    resume-parse.mjs                           简历文本解析（教育 / 工作经历）
    score-tiers.mjs / degree.mjs               档位阈值、学历词汇表

  配置
    config/scoring-prompt-with-jd.md           AI 评分提示词模板
    %AppData%\resume-ai-scorer\jd-descriptions\  岗位描述（存用户数据目录，升级不丢）
  ```
- **常用命令**：
  ```bash
  npm install                 # 安装依赖
  npm start                   # 开发模式运行
  npm run pack                # 打包发布（图标 → electron-builder → NSIS → release）
  npm run test:email          # 邮件模块测试
  ```
- **开发文档**：完整模块清单、核心流程与开发约定详见 [CLAUDE.md](CLAUDE.md)

---

## 使用许可（License）

本软件采用 PolyForm Noncommercial License 1.0.0 许可协议：

1. **允许非商业使用**：个人学习、研究、实验、爱好项目，以及学校、慈善机构、公立科研机构、公共安全与卫生机构、环保组织、政府机构等非营利主体，均可免费使用、修改、分发本软件
2. **必须署名**：转发、分发或二次开发时，必须保留版权声明（`Required Notice: Copyright © 2026 KuroNya39`），并附上协议全文或协议网址
3. **禁止商用**：不得将本软件（或基于本软件修改的版本）用于任何商业目的，包括公司或其他组织在经营活动中使用，或用于获取商业利益

完整协议见 [LICENSE.md](LICENSE.md)，也可查看 [PolyForm 官网](https://polyformproject.org/licenses/noncommercial/1.0.0/)。

如需商业授权或其他授权，请通过 <https://github.com/KuroNya39> 联系作者。
