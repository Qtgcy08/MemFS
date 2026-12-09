# MemFS 3.12.10 更新详情

---

## 一、版本信息

| 项目 | 内容 |
|------|------|
| 起始版本 | v3.8.1 (6647f06) |
| 最新版本 | v3.12.10 (072dd3e) |
| 提交总数 | 33 个（含 merge 回带的早期提交） |
| 文件改动 | 10 文件, +749 / −115 |
| 新增测试 | `test_index_rebuild_coalesce.mjs`、`test_mcp_legacy_grep.mjs` |

---

## 二、提交列表

| # | Commit | 消息 |
|---|--------|------|
| 1 | 072dd3e | chore: release v3.12.10 |
| 2 | 6d40f45 | chore: release v3.12.10 - calendar version for Moegirl Mochou birthday, add Ada Lovelace easter egg, keep verbatim sentences in observations |
| 3 | f48e553 | fix(git): pin gc.auto=1000 in the auto-gc call |
| 4 | 7b83099 | docs(skill): correct addObservation contract and write the hook rule |
| 5 | 34b9733 | fix(git): drive auto-gc by gc.auto and log checked counts |
| 6 | 07eb59e | chore: release v3.8.4 |
| 7 | af7325d | perf(index): coalesce rebuilds per write burst, batch updateObservation |
| 8 | d1a5d6b | chore: release v3.8.3 |
| 9 | ffeca30 | docs(search): correct the full-query boost comments (5x/10x -> 20x/3x) |
| 10 | e211de5 | fix(search): observations appended to an entity were unreachable in both search paths |
| 11 | 4ad086e | docs: add three-gate checklist before buildEntity in best practices |
| 12 | 4d7192a | fix: deduplicate recycleObservation force hint and group skipped warnings by referencing entity |
| 13 | 1752d91 | chore: release v3.8.2 |
| 14 | e38ca5f | Merge branch 'master' of https://github.com/Qtgcy08/MemFS |
| 15 | 3f77685 | chore: release v2.5.21 |
| 16 | 7e5d95d | feat: observations/relations 条目间添加空行 |
| 17 | 1da1168 | fix: createRelation 校验实体存在；add export2_md converter |
| 18 | 827b649 | fix: readObservation time=true updatedAt=null schema validation |
| 19 | 6a3d702 | chore: .gitignore 追加 graph.pdf |
| 20 | 825e69f | chore: .gitignore 排除 graph.png/graph.svg |
| 21 | 6a52811 | feat: getConsole 添加 now at 实时统计/over startup 启动标记/logs 参数控制 git 条目数 |
| 22 | c9aaa90 | docs: beautify Chinese documentation link badge and move to top |
| 23 | 26723a8 | chore: release v2.4.18 |
| 24 | 56b48f0 | fix: 修复 getConsole 输出重复的 Auto-committed 日志问题 |
| 25 | 5378e95 | docs: 补充观察所有权转移模式（unlinkObservation + addObservation link） |
| 26 | 63aa85a | docs: 统一工具表格格式，修正文档与代码不一致 |
| 27 | d938fbc | fix: readObservation/readNode 返回缺失的 updatedAt 字段 |
| 28 | 013946a | docs: 补充观察正文索引与查询的差异说明 |
| 29 | 03e1093 | fix: 修复重复索引重建问题 + ensureIndex 接受 label 参数 |
| 30 | fa06dbe | fix: updatedAt null bug, recycle warning, index logging |
| 31 | b24bddb | Merge branch 'dev' |
| 32 | a01a248 | merge: merge dev into master for 2.4.12 release |
| 33 | 4413ec4 | docs: remove MEMORY_FILE_PATH - deprecated in v2.0 |

---

## 三、这一版改了什么

> 五件事：**搜索可达性**（追加的 observation 以前查不到）、**写入不放大**（N 次写入只重建一次索引）、**契约对齐**（description 与 schema 各说各话）、**量纲对齐**（gc 按对象数而非提交数）、**文档收敛**（observation 的写法成了可判定的规则）。README 之外的 API 形状没有变化。

### 3.1 追加的 observation 以前查不到

`e211de5` 修的是一个静默失效：实体建立后再 `addObservation` 追加的正文，**在 hybrid 和 traditional 两条搜索路径上都不可达**。索引里留着建卡那一刻的快照，后续 append 没有把它带进来。

这不是排序问题，是「写入成功、检索假装没这回事」。修复后新增 `test_mcp_legacy_grep.mjs` 钉住两件事：追加的 observation 必须可命中，且 `maxObservationsPerEntity` 在传统路径上必须被遵守（以前是 head-slice，截在追加之前）。

### 3.2 一次工具调用里的 N 次写入只重建一次索引

`af7325d` 之前，每次写入都触发一次完整的 BM25 + Fuse 重建。`updateObservation` 批量改 50 条，就重建 50 次。

现在 `rebuildIndex()` 从不阻塞：它先把 `isIndexed` 翻掉，再挂一个**尾随**定时器（`INDEX_REBUILD_IDLE_MS = 500`，被 `INDEX_REBUILD_MAX_DELAY_MS = 5000` 封顶），所以一个 burst 内 N 次写入只付一次重建。

两个正确性护栏：

| 机制 | 防的是什么 |
|------|-----------|
| `_indexGeneration` 每次 mutation 自增 | 构建期间来了写入，那次构建已过期，不得把 `isIndexed` 置真 |
| `_buildPromise` 共享 | 并发 `ensureIndex()` 共用一个构建，不重复算 |

定时器不参与正确性：`searchNode()` 搜索前 `await ensureIndex()`，所以永远不会搜到陈旧索引。`test_index_rebuild_coalesce.mjs`（202 行）把这几条都钉住了。

### 3.3 auto-gc 的阈值跟着代码走

`34b9733` + `f48e553`：以前 `git gc --auto` 的行为取决于用户本地 `gc.auto` 配置，同一份代码在两台机器上打包时机不同。现在调用点显式钉 `gc.auto=1000`，并在调用前后打 loose object 计数。提交计数只用作**检查节奏**，真正的阈值是松散对象数——因为 git 是按松散对象打包的，不是按提交打包的。

### 3.3 工具描述与 inputSchema 说的是两件事

`addObservation` 的 description 原先写着「mode 由字段推断」，而 inputSchema 的 `discriminatedUnion` 要求每条 observation 显式给 `mode`。**照 description 抄，会吃到 `-32602`。**

这类错不是笔误，是两个真相源各说各话：模型读的是 description，校验的是 schema。修的时候没有只改一处——SKILL.md 里所有示例都换成了真实 schema：

```js
{ observations: [{ mode, entityName, contents }] }
```

### 3.4 gc 的两个数不在一个量纲上

原先的 auto-gc 按**提交次数**触发，而 git 是按**松散对象数**打包（`gc.auto`）。两者不是一个量纲——一次提交可以产生 0 个或 50 个松散对象，所以「每 20 个提交检查一次」既不保证及时，也不保证必要。

改成：提交计数只当**检查节奏**，真正的阈值钉在调用里（`git -c gc.auto=1000 gc --auto`），无论用户本地怎么配。日志同时改成 `gc --auto checked: loose objects X -> Y`——只报观测，不替 git 下结论。因为 `git gc --auto` 判定「不需要」时退出码同样是 0，旧日志把「问过了」写成了「做完了」。

### 3.5 文档：observation 的写法收敛成可判定的规则

| 条款 | 说了什么 |
|:---|:---|
| §6.1 五条标准 | 粒度规则定为「一个判断 + 撑住它的最少事实 + 一个钩子」 |
| §6.1.1 表达层不压缩 | 删元信息可以，改写原句不行；好句子是**接口**，摘要不是 |
| §6.1.2 钩子的三种长法 | 同构钩 / 分界钩 / 判据钩 |

---

## 四、版本号彩蛋

```
v3.12.10 = 12/10 = 徵羽摩柯生日（12 月 10 日）
         同日 = 阿达·洛芙莱斯诞辰（1815-12-10，211 周年）
```

一个日子，两位：一位是 V 家五人的键盘手，一位是第一个写程序的人。都是 12 月 10 日。

`getConsole(easterEgg=true)` 会输出：

```
🎹 商音落键，摩柯蓝 0080FF —— 徵羽摩柯8周年生日快乐！[v3.12.10]
🧮 诗人之女，代码之始 —— 阿达·洛芙莱斯211周年诞辰！[v3.12.10]
```

---

## 五、升级提示

无破坏性变更。`searchNode` / `addObservation` / `readNode` 的参数与返回结构均未改动；本版只改「同一个查询能不能查到该查到的东西」和「写多快」。
