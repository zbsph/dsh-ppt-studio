# 踩坑索引（症状 → 根因 → 修法）


## A. 校验与结构声明

| # | 症状（门禁/报错原话） | 根因 | 修法 |
|---|---|---|---|
| A1 | `contains: non-empty array of element ids` | 给**没有内容**的形状写了 `contains: []` | 无内容就**整个省略** `contains` |
| A2 | `contains 声明不成立：父盒未真正包含子元素（pad=0）` | 子元素实际**不在**父盒矩形内（常见于"父盒加高/挪动，子元素没跟着动"） | 改父盒尺寸时**同步重排内部**（三处一起改：盒 / 标题 / 副标题） |
| A3 | `"xxx" 不是本页元素 id（防呆）` | `contains` 里引用了**不存在**的元素（或漏发该元素） | 先发元素再引用；或删掉该 id |
| A4 | `unexpected-overlap：容器 × 内部卡片` | 容器**没登记**住在里面的元素（象限容器→风险卡、泳道带→本道任务） | 容器的 `contains` 列出**全部**内部元素 id |
| A5 | `relation-invalid：容器 × 芯片内文字` | 把**芯片里的文字**当成了外层带的子元素（它属于芯片） | 文字只登记在**直接父级**的 `contains` 里 |
| A6 | `declared-stale：预期重叠声明已失效` | `expectedOverlaps` **过度声明**（声明了一对实际不相交的元素） | 只声明**真正相交**的对；删掉多余的 |

## B. 连线与几何

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| B1 | 页面上出现**莫名长横线**，或线端点"吸附"到别的元素上 | 线的端点**不在任何元素边上** ⇒ 引擎自动吸附 | 端点**精确落在元素边**（x = 卡左边/右边，y = 卡心） |
| B2 | `unexpected-overlap：卡 × 线`（交叠十几像素） | 线的起点画在卡**内部**（如 `A.x + 6`） | 端点改到**卡边**（`A.x`）并声明 `side: left` 等 |
| B3 | `unexpected-overlap：泳道带 × 跨道连线` | 跨道连线**必然**穿带（泳道图的设计本质） | 按纪律**显式声明** `expectedOverlaps` 并写明"属设计意图"，**不得改门禁** |
| B4 | 回边竖管**压住卡下标签** | 车道基准没让开标签带 | 车道整体下移（≥ 标签带高 + 8px）；标签放在车道**上方** |
| B5 | `style-connector-off-target：还有 4.0px` | 连接符尖端离目标轮廓太远 | 尖端**贴住**目标边（±2.5px 内） |
| B6 | 环形图连线从卡心出发、压住卡片 | 同 B2 | 用**卡边 + 沿环方向**裁剪端点（`off ≈ 半卡宽`） |

## C. 文字与间距

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| C1 | `text-overflow：估算宽 65px / 容器 44px` | 节点多于列宽、或左对齐槽位没重算 | 槽宽从卡片重算；**放不下按度量自动缩字号**（下限 9pt） |
| C2 | `content-collision：标题 × 副标题`（交叠 2px） | 两行文字框挨太紧 | 拉开 ≥4px；或加高父盒并两行一起重排 |
| C3 | `style-badge-too-tight`（徽标压字） | 徽标竖栏居中，压到第二行文字 | **有副标题时徽标与标题同行** |
| C4 | `style-contrast-low：1.22:1`（白字压浅蓝渐变） | 浅色/渐变底上硬用白字 | 文字色按**对比度自动选**；渐变要按 **stops 两端取最差**判 |
| C5 | 标签被线穿过 | 标签落在车道上 | 标签移到车道**上方**一行 |

## D. 工程与流程（我踩过、代价最大的）

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| D1 | `ReferenceError: require is not defined in ES module scope` | 脚本存成 `.mjs` 却用 `require` | CJS 用 `.cjs`；ESM 用 `import` |
| D2 | 脚本语法错、输出乱码/`ParserError`，反复改不对 | 把带 `\n`、引号的复杂 JS **塞进 PowerShell here-string** ⇒ 转义层层叠加 | **用文件工具直接写脚本文件**（字节可控）或**直接写 YAML** |
| D3 | `Slides.Item : Integer out of range. 2 is not in…` | 渲染请求的页数 > pptx 实际页数 | 按 `ctx.pages.length` **动态**传页数 |
| D4 | 改了引擎"看起来修好了"，用户打开的还是旧文件 | **只改代码没重出产物** | 铁律：改了引擎/页面 ⇒ **重出 pptx/PNG 并替换到位** |
| D5 | 只看坐标就宣布"修好了"，实际图上仍有问题 | 数值 ≠ 观感 | 铁律：**先读图再下结论**；图与门禁互补，二者都给 |
| D6 | 补丁"语法正确、构建通过"，目标却没变化 | 锚点落在**别的族/别的分支**（8 个族共用相似代码） | **插桩定位**（在可疑函数里放唯一标记，渲染后看 notes 是否出现）；或先算**函数区间**只改区间内 |
| D7 | 门禁/合规抓不到"内容缺失"（如标签全丢） | 门禁只查几何与可读性，不查语义完整性 | 与**旧版并排读图**对照内容；把"每条边都要有标签"写进清单 |
| D8 | 复杂度量爆炸：改了盒高，子元素掉出盒外 | 尺寸改动**没有联动** | 改尺寸时**同时**检查：父盒、内部元素、连线端点 |

## E. 渲染与交付通路（2026-09 实测补充）

| # | 症状 | 根因 | 修法 |
|---|---|---|---|
| E1 | 交付的 PNG 与源码/门禁不一致（改了页面但图没变），且 sha 与旧版一字不差 | **有进程打开着目标 pptx（尤其 PowerPoint）**⇒ COM `Presentations.Open` 拿到的是**内存里的旧副本**，静默渲染旧内容 | 渲染前确认没有进程占用该 pptx；**重出前先清空输出目录**，避免旧 PNG 残留被当成新图复制 |
| E2 | `exportPptx` 抛 `open … .pptx`（EBUSY/EPERM）、管线中断 | 同上，文件被 PowerPoint 锁住 | 请用户关闭后重出；或导出到新文件名 |
| E3 | 复制出的 PNG 是别的/更早的页面 | 复制步骤依赖渲染器输出名（`01.png…`），若渲染失败/被锁则**复制的是上次残留** | 渲染后校验输出文件的时间戳/sha 再复制；失败就中断，别静默复制 |
| E4 | 读图复核时看到的是旧图（同路径读两次结果完全相同） | 看图通路**按路径缓存**了归一化副本 | 复核大改后的页面时，**复制到新文件名再读**（或改路径） |

## B7. 斜边 prst 的端点：轮廓 ≠ bbox

| 症状 | 根因 | 修法 |
|---|---|---|
| 平行四边形/chevron 等斜边形状旁边，箭头看着"没接上"（留 ~15px 缝） | `parallelogram` 的路径是 `(0,h)→(x1,0)→(w,0)→(w−x1,h)`，`x1 = adj/100000 × min(w,h)`（默认 adj=25000）⇒ **腰高处可见边比 bbox 内缩 x1/2** | 端点按**轮廓**算：左/右侧各内缩 `x1/2`（118 高时约 15px） |
| 按轮廓修完反而报 `unexpected-overlap 形状×线` | **门禁按 bbox 判形状** ⇒ 端点进入 bbox 必报重叠 | 这属 bbox×斜边轮廓的**固有偏差**，按纪律 `expectedOverlaps` **显式声明并写明理由**（不是掩盖缺陷）；或改从**上下边**接入（水平边无内缩，最干净） |

| E5 | `node scripts/smoke.mjs` 第二次跑**必然崩溃**（`templates.js:334 目标目录已存在 deck.yaml，拒绝覆盖`） | smoke **非幂等**：它固定用 `examples/smoke/.tmp-home/_ws` 做模板物化目标，跑完不清理 ⇒ 残留 | 复跑前先 `Remove-Item examples\smoke\.tmp-home -Recurse -Force`。另：**"崩"与"断言红"要分清**——崩多为环境/残留，红才是真回归；盲目把崩当成自己的代码问题会浪费整轮 |

**E5 补充（2026-09 实测第二次踩到）**：只清 `.tmp-home` 不够 —— smoke 还会改写多种 fixture
（`band-smoke / media-smoke / overlap-smoke / scaffold-smoke / v3-smoke / smoke`）。
实测现象：`✗ 连线：全部 6 条 cxnSp 已导出` + `TypeError: Cannot read properties of undefined (reading 'flipH')`
（看似"导入导出坏了"，实为**残留副本**）。稳妥配方：

```powershell
Remove-Item examples\smoke\.tmp-home -Recurse -Force -ErrorAction SilentlyContinue
git checkout -- examples     # 把被 smoke 改写的跟踪 fixture 恢复原样
node scripts/smoke.mjs
```

判据：**同一 HEAD 下上一轮 322/0、这一轮崩溃 ⇒ 先怀疑 fixture，再怀疑代码**（本阶段两次都是 fixture）。



## F. 流程坑（发版准备期实测，血泪级）

- **F1 清 fixture 只能用 `git checkout -- examples/smoke`** —— 用 `git checkout -- examples` 会连 `examples/hand-drawn/gen/*.cjs` 一起回滚，把刚做的手画/生成器修改一并抹掉（实测损失过一次修复）。
- **F2 参数化功能必须同时测「缺省路径」** —— `const X = argv[2] || X` 这类自引用（TDZ）会被「只测带参数路径」短路掩盖 ⇒ 缺省路径必崩且躲过全部测试；生成器现由 `check-generators.mjs`（语法级）兜底，运行期覆盖仍未做（见已知限制）。
- **F3 改基线必须留痕** —— `--capture` 曾整文件覆写导致上次原因丢失；现保留 `history` + 支持 `--reason`，且 `verify-handdrawn` 会**断言** history 与 reason 存在。
- **F4 破坏性脚本先只读定位、全量断言，再动手** —— 边定位边删 ⇒「定位失败时已删一半」；范式：Phase A 打印现场 + 断言 ⇒ Phase B 执行（异常即 `git reset --hard`）。
- **F5 多步脚本里每个判据都要单独取退出码** —— 曾在 `check-*` 子检查失败时因 `$LASTEXITCODE` 取到的是别的命令而**误提交**（后经 amend 更正）⇒ 判据不过不提交。
- **F6 Windows 工具链三坑** —— `npm`/`tar` 是垫片 ⇒ 必须 `execSync`（`execFileSync` 直接 ENOENT）；命令输出带 `\r` ⇒ 精确匹配前先去掉；检查器扫描要排除自身（词表自指）。

## G. 发布通道坑（2026-09-30 实测）

- **G1 推 tag ≠ 发布** ✗ —— `publish.yml` 由 **`release` 事件**触发（OIDC 受信发布）⇒ 只推 `v1.2.1` 不会发；必须创建 GitHub Release。1.2.1 首次就因此静默没发（registry 停在 1.2.0）。
- **G2 别把本地 `npm publish` 的失败当发布失败** ✗ —— 本机无 npm 凭据（E401）是**设计如此**；发布判据只能是 **registry 现状**（`npm view … version`）。
- **G3 创建 Release 就等于发布** ✗ —— 未获用户明确指令不得创建 Release；撤回需**删 Release + `gh run cancel`**（本地 pack 的 tag 不会自动发）。
- **G4 skill 的 frontmatter 是 YAML** ✗ —— 描述里写 `role: decoration` 这类含 **`: `** 的纯量会导致该 skill **静默解析失败**（症状：14 个对、1 个不见）⇒ 描述里用全角「：」或加引号。
- **G5 用自己的注册器自证** ✓ —— 改完 skill 立刻跑 `bundledSkillNames()`（插件自带扫描器）确认数量与名字，**别等装到用户机器上才发现**。

## H. DSH 升级适配坑（2026-10-17）

- **H1 升级会改标准预设** ✗ —— 0.2.1-rc.2 把 standard 组合行 19→22，且参照位置迁到 `dsh-web-app/presets/standard.patch.yml` 的 `config.plugins`；**0.2.2-rc.3 又改了行内容**（`tool-fs.applyPatch`、`skill-filesystem.customSkillDirs`、`delegation` 删 `tool-subagent-list-agents` 并改子代理配置键、新增 `tool-office`）⇒ 每次升级后**先跑 `check-preset`**，再按新基准重写 `agent-presets/ppt/agent.cordis.yml`（保留 `persona` 有意差异）。旧宿主上未同步的预设会被判 broken（选择器看不到「PPT 工作室」）。
- **H2 别拿旧清单判版本** ✗ —— `~/.dsh/dsh-runtimes/*/runtime.json` 的 `desktopVersion` 可能是旧的；运行宿主版本看 `app.asar/package.json` + `plugin_manager list_bundles` 的 bundle 版本。
- **H3 全局 npm CLI 中断安装会坏** ✗ —— 超时/断网会留下残缺树 + `EEXIST` shim，表现为 `Cannot find module ...lib/bin.js`；修法：删 `%APPDATA%\npm\dsh*` 与 `node_modules\@deepseek-ai\dsh` 后**后台**重装；且**不要用 `| tail` 之类的管道去取退出码**。
- **H4 verify:products 需要导出目录存在** ✗ —— 缺 `ppt-deliverable/手画12+1/` 会在导出阶段 ENOENT；先建目录再跑。
- **H5 历史生成器会写 skills** ✗ —— `examples/hand-drawn/gen/s3.cjs` 曾直接写 `skills/*`；已加 `ALLOW_HISTORICAL=1` 保护、默认跳过，防误跑覆盖正式 skill。

- **H6 CI 被测的 DSH 版本必须是单源、并与目标端一致** ✗ —— 版本写在 `dsh-target.json`（唯一事实源），CI 用 `node -p` 读它；`docs/14` 的 `dsh-target:` 行与 `dsh.engines.dsh` 下限由 `scripts/check-dsh-target.mjs`（并入 `npm test`）强制一致。历史上曾把手写死版钉在 `0.1.6-alpha.2`，而预设来自 0.2.1 ⇒ 旧 mount base 解析不到新行 ⇒ 安装自证 27/1 假红；另设 `dsh-next-probe.yml` 用 `@next` 周检（只告警、不拦 PR），提前暴露「上游已变、该适配了」。

- **H7 link: ↔ registry 规格切换会留下符号链接残骸** ✗ —— 把本地 `link:` 安装换成 npm 规格时，pnpm 的 `importPackage` 会尝试导入旧链接目标（内含符号链接）⇒ Windows 普通用户报 `ERR_PNPM_EPERM`。修法：删掉 profile 的 `node_modules/dsh-ppt-studio` 链接与 `node_modules/.pnpm/*dsh-ppt-studio*`，再重新安装。

- **H8 prompt 段模板变量越界会在回合开始直接失败** ✗ —— DSH 的 prompt section 按 section 注册变量：`deployment:persona-suffix` 只有 `provider`/`model`。写 `{{cwd}}` 这类未注册变量 ⇒ `unknown prompt variable`，**整轮对话起不来**（静态检查与装配探针都不一定发现）。现由 `check-preset.mjs` 的模板变量守卫在 `npm test` 拦住（白名单 `model`/`provider`）。

- **H11 DSH 0.4.0 再改 standard 预设：delegation 组被拆、workflow/ralph 退役** ✗ —— 0.4.0-alpha.1 的 standard 新增 `progress-updates`；`delegation` 组（`cordis:group` + `isolate.workflowEngine`）拆回顶层 `tool-subagent-control` / `tool-subagent` / `tool-subagent-fork`；`workflow-ptc`、`tool-workflow` 行随 workflow/Ralph 工具移除（v0.3.0-rc.3）；`tool-plugin-manager.disabled` 从 `true` 改为 `!!js "!ctx.get('profileContext')"`；同时 DSH 移除 `@deepseek-ai/dsh-agent-tool-presentation` 选择器（v0.3.0-rc.4）。旧预设 ⇒ broken。升级后照旧先 `check-preset --require` + 真宿主 `verify-preset-scope`；测试用 CLI 需与桌面端同版（`npm view @deepseek-ai/dsh dist-tags`，`alpha` 标签即 0.4.0-alpha.1）。

- **H10 DSH 0.3.0 又改 standard 预设与工具契约** ✗ —— 0.3.0-rc.1 的 standard：`tool-fs` 不再写 `applyPatch` 配置、新增 `tool-cordis`、`tool-office` 被 `tool-document` 取代 ⇒ 旧预设 broken（真宿主 `tool-office … never started`）；同时 `ToolDefinition` 强制 `output { schema, render }`（缺了 22 个工具全部注册失败）、内置 office 合成单 `office` 技能且工具改名 `document_*`、Node 要求 `^24.22.3 || >=26.13.1`。升级后先跑 `check-preset --require` + 真宿主 `verify-preset-scope`，再更新 `engines.dsh`/`engines.node`/`dsh-target.json` 三处。

- **H9 `npm publish` 的 registry 元数据是异步传播的** ✗ —— 发布步会先输出 `Your package is being processed…` 并返回 0，但 `registry.npmjs.org/<pkg>/<version>` 可能数分钟后才可见。**短窗口的"发后自证"会假红**（1.2.3 就是这样：发布成功、自证 5 分钟超时失败）。判据：以 registry 直接 HTTP 可见 + integrity 与本地 tgz 一致为准；自证窗口已放宽到 20 分钟。
