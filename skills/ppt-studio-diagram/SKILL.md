---
name: ppt-studio-diagram
description: 复杂图绘制总纲：何时调用哪个机制（attach/正交化/结构声明/门禁 code 对照）、12 类图的配方索引、验证纪律与坑表。
whenToUse: 要画任何非模板化的复杂图（流程/泳道/层级/时序/状态机/漏斗/环/矩阵/时间轴/对比/分层）或手画遇阻、门禁报错时加载。
---
# 复杂图绘制总纲（手画 + 按需查阅子 skill）

> **优先级**：用户指令 > 本手册经验值 > 工具默认。本手册给的是启发式与反例，**不定义任何门禁数值**；
>
> **智能体模式**：本预设用 `run_code` 调用工具；下文 `ppt_*` 均指 SDK 绑定 `tools.ppt_*`（如 `inspect(await tools.ppt_verify({dir: '...'}))`），不是可直接调用的原生工具。
>
> **参考文档**（与本 `SKILL.md` 同目录，用 resourceBase 定位）：`mechanisms.md`（机制/门禁 code）、`verify.md`、`routing.md`、`capability-matrix.md`、`composition.md`、`pitfalls.md`、`text-and-spacing.md`。先读 `mechanisms.md`，再按图型读对应配方。

## 铁律（每条都有代价换来的）
1. **先图后数**：任何"画好了/修好了"的结论，必须**先渲染并亲眼看图**才能下；坐标与门禁数字只作辅助。
2. **改了引擎/改了页 ⇒ 必须重出产物**（PNG/pptx）并替换到位；只改代码不重出 = 未完成。
3. **出图必过门禁**：在 `run_code` 里用 `tools.ppt_render` → `tools.ppt_verify` 逐页检查；有错先定位再改，绝不改门禁迁就图。
4. **占位必预留**：标题带 / 标签带 / 徽标栏 / 导轨栏，**先算好空间再摆元素**；后摆的东西不许压已有的。
5. **连线端点必须落在元素边上**：线的端点若不与任何元素边重合，引擎会**吸附**到附近元素 ⇒ 出现莫名长线。
6. **能力边界如实标注**：引擎不支持的东西（阴影/高光/手绘笔触）不要假装；要么不用，要么标"近似/不支持"。
7. **每条边都必须有标签**：图上任何转移/连线都要能读出"从哪到哪、什么条件"；缺标签 = **内容缺失**。门禁抓不到（实测主链 5 条标签全丢，门禁仍 0 错）——只能靠看图与旧版并排发现。
8. **有意重叠要声明**：`expectedOverlaps` 只用于**真有意**的穿入（如回路进分组容器），并写明理由；绝不用来掩盖缺陷。

## 固定流程
1. 读子 skill 拿**配方数值**（一族一份：骨架 → 流向 → 尺寸/间距 → 该族坑 → 检查清单）。
2. 生成 `elements:`（显式坐标）→ `tools.ppt_check` → `tools.ppt_render`（出 HTML+layout.json）。
3. `tools.ppt_verify` 逐页过门禁 → 有错就改（对照 pitfalls）。
4. `tools.ppt_export` → **真渲染 PNG**：`tools.ppt_visual`（PowerPoint COM 优先；无 Office 降级）；不可用时用 `tools.ppt_shot` 截预览 HTML。
5. **自己读图**：看层级/留白/避让/连线语义（谁指向谁）→ 不满意就地改 → 回到 2。
6. 交付：PNG + pptx + 一句"这页看什么"的说明。

## 两条看图通路（都用 SDK 绑定）
- 成品真渲染：`tools.ppt_visual({pptx, out, pages})`——优先 PowerPoint COM；无 Office 时降级到捆绑 LibreOffice kit，并标注引擎差异；结果要 `read_image` 逐页看。
- 预览截图：`tools.ppt_shot({dir, index, overview})`——Edge/Chrome 无头截 HTML 预览；适合快速看图与整览节奏检查。

> 用户安装的 npm 包不含 `src/` 与仓库回归语料；本技能不要求用户跑 `npm test` 或仓库维护脚本。
