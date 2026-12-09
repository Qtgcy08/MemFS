# MemFS 索引持久化技术报告

> 版本基准：`v3.12.10` 之后（`8d2b0fc`）。实测环境：Windows 11 / Node v26.13.1 / 内置 `node:sqlite` 3.54.1。
> 全部数字来自本机 `G:\AI\memory\memfs` 的真实语料（493 实体 / 4,296 观察 / 1,020 关系 / memory.jsonl 1.95 MB），
> 不是构造数据。凡未实测的结论，本文会明说未实测。

---

## 一、摘要

CLI 每次调用都会拉起一个新进程，因此每次都要从零重建 BM25 倒排索引。本报告记录把这套索引持久化到 SQLite 的全过程、
三个互相否定的实现方案，以及过程中暴露的八个缺陷。

| 场景 | 改造前 | 改造后 | 倍数 |
|:---|:---|:---|:---|
| 数据未变（复用索引） | 1,800 ms | **5 ms** | ×360 |
| 写入一个实体后重建 | 1,800 ms | **49 ms** | ×37 |
| 全量重建（首次 / 指纹失配） | 1,067 ms | 5,004 ms | ×0.21（**变慢**） |

两件事必须同时说清：**读路径快了两个量级，全量构建慢了 4.7 倍。** 这个方案只在"写少读多"成立；
如果每次操作都伴随写入且不重复读，它比改造前更慢。

---

## 二、问题：被冷启动吞掉的 1.8 秒

一次 CLI 调用的成本拆解：

```
memory.jsonl          1.95 MB
单次 CLI 调用         1,789 / 1,842 / 1,810 ms（三次实测）
纯 `node -e 0` 基线    58 / 62 ms
```

| 阶段 | 耗时 | 占比 |
|:---|:---|:---|
| Node 进程启动 | ~60 ms | 3% |
| 构建 BM25 索引 | 1,067 ms | 59% |
| MCP SDK / 工具注册 / jsonl 解析 / git 检查 | ~650 ms | 36% |
| 真正的查询 | 几 ms | <1% |

服务端自己的日志就是证据：`[MCP Server] Index built: 39.21 MB in 1067ms`。
**1.95 MB 的数据建出 39.21 MB 的索引**，而它在 CLI 进程里只活到 1.8 秒结束。

同时存在的第二个问题：那份 39 MB 倒排表**常驻内存**，MCP 常驻模式下会一直占着。

---

## 三、架构：三层分离

```
memory.jsonl          ← 唯一真相源，git 管理，人类可读可 diff
    │  SHA-256 指纹
    ▼
.memfs-index.sqlite   ← 派生索引，可随时删除重建，进 .gitignore
    │  倒排查询
    ▼
进程内查询            ← 只持有"本次查询命中的行"，不再持有全量倒排表
```

不变量（这三条决定了一切后续设计）：

1. **删掉 SQLite 文件不丢任何数据**，下次启动重建。
2. **指纹不符即重建**，永不信任一个可能过期的索引。
3. **索引坏了不能让搜索跟着坏**：任何异常都回退到堆索引，搜索功能不降级为报错。

---

## 四、Schema 的三代演进

### v1：文本直存（失败）

```sql
postings(token TEXT, doc_id TEXT, entity_name TEXT)
```

| 指标 | 数值 |
|:---|:---|
| 首次构建 | **25,994 ms** |
| 索引体积 | **92.6 MB**（数据 1.95 MB，**47 倍**） |
| 复用 | 15 ms |

失败原因：一个实体名会被写进它名下每一条 posting。493 个实体、113 万条 posting、每条带几十字节中文实体名，
**92 MB 基本都是重复字符串**。插入慢是同一个原因：每行一个三列文本的 `stmt.run()`。

### v2：整数化（可用，但写后读仍慢）

```sql
tokens(id INTEGER PRIMARY KEY, token TEXT UNIQUE)
docs(id INTEGER PRIMARY KEY, doc_id TEXT, entity_name TEXT, field TEXT, len INTEGER)
entities(id INTEGER PRIMARY KEY, name TEXT UNIQUE)
doc_entities(doc_id INT, entity_id INT)          -- 共享 observation 的归属
postings(token_id INT, doc_id INT)  PRIMARY KEY (token_id, doc_id) WITHOUT ROWID
bold(doc_id INT, token_id INT)
```

每行从"token 文本 + doc_id 文本 + 实体名文本"压到**两个整数**。

| 指标 | v1 | v2 |
|:---|:---|:---|
| 首次构建 | 25,994 ms | **4,331 ms** |
| 体积 | 92.6 MB | **47.7 MB** |
| 复用 | 15 ms | 15 ms |

`PRAGMA synchronous=OFF` + `cache_size=-65536` 贡献了其中约 3 倍的构建加速。索引是缓存，
崩溃后靠指纹发现并重建，因此关掉同步写是安全的。

### v3：补上反向索引（当前版本）

```sql
CREATE INDEX idx_postings_doc ON postings(doc_id);
```

**这一行是整个项目里收益最大的单点改动。** 见第七节第 1 条。

---

## 五、四个关键决策及其代价

| 决策 | 选了什么 | 代价 | 为什么仍然值得 |
|:---|:---|:---|:---|
| 指纹来源 | 被索引的 **graph**，不是磁盘文件 | 每次构建要多一次 `JSON.stringify` | 文件可能还没落盘，文件和图会是两份数据 |
| df 表 | **不存**，查询时 `COUNT(*)` 现算 | 每次查询多 N 次索引查找（N=查询词数） | df 是派生数据，存了就要有人负责维护它 |
| 事务粒度 | 整个实体一个事务 | 单文档失败要整实体回滚 | 一个实体的更新是原子语义，不该出现半个实体 |
| 构建期 PRAGMA | `synchronous=OFF` | 断电时索引可能损坏 | 指纹会发现它，删掉重建即可 |

---

## 六、全量 vs 增量

```
读 memory.jsonl → SHA-256 指纹
  ├─ 指纹一致 且 dirty 为空 → attachSql()          （reused, 5 ms）
  ├─ 指纹变化 且 dirty 非空 → 只重建 dirty 实体     （incremental, 49 ms）
  ├─ 指纹变化 且 dirty 为空 → 全量重建（外部改动，如 git pull）
  └─ 读不到 / 打不开       → 退回堆索引 + 告警日志
```

`dirty` 集合从哪来：`saveGraph` 是所有写操作的唯一出口，但**它只知道"图变了"，不知道"谁变了"**。

所以每次 `loadGraph` 时留一份**签名快照**：

```js
this._signatures = {
    entities: new Map(name → JSON.stringify([entityType, definition, definitionSource, observationIds])),
    observations: new Map(id → content)
};
```

写入后对比快照与当前图，得出脏实体名。**观察内容变了要回溯到所有引用它的实体**——
漏一个，那个实体会继续用旧文本被搜到，而原文已是新内容。

---

## 七、八个缺陷的解剖

这一节是本报告的主要价值。八个缺陷里有五个**不会抛异常**，只会安静地给出错误结果。

### 1. `postings` 缺 `doc_id` 索引 —— 增量慢 30 倍（1,471 ms → 49 ms）

主键是 `(token_id, doc_id)`，适合"哪些文档包含这个词"，不适合"这个文档包含哪些词"。
`DELETE FROM postings WHERE doc_id = ?` 因此**全表扫描 113 万行**，而 `removeEntity` 要对实体的每个 doc 执行一次。

发现它的方式不是读代码，是**算比值**：全量 4,077 ms 处理 6,330 个 doc（0.64 ms/个），
增量 1,471 ms 处理 20 个 doc（73 ms/个）。两个量级不可能来自同一份逻辑。

### 2. `isFresh` 否决 `dirty` —— 增量永远不触发

```js
if (this.sqlite.isFresh(fingerprint)) {   // "文件没变"
    this._dirty.clear();                  // 顺手把"我知道谁变了"抹掉
    return "reused";
}
```

指纹回答"文件变了没有"，dirty 回答"变了哪些"。**前者是推断，后者是事实，而推断被允许否决事实，
并且在否决时销毁了事实。** 修复：`if (this._dirty.size === 0 && this.sqlite.isFresh(...))`。

### 3. 指纹取自文件 —— `loadGraph` 在文件缺失时回退

`fsp.readFile(memoryFilePath)` 在首次启动（文件还没创建）时 ENOENT，索引构建直接回退堆模式。
改为 `fingerprintOf(JSON.stringify(graph))`：**指纹描述要索引的数据，不描述数据的存储位置。**

### 4. `sqliteDisabled` 一次失败永久禁用

启动时一次 ENOENT，整个进程再也不碰 SQLite。**瞬时故障被锁成了永久状态。**

### 5. 共享 observation 的实体归属 —— 分数算错实体

一个 observation 被两个实体引用时，堆索引的行为是：`documents.set()` 覆盖（实体名变成后一个），
但 `entityIndex` 两个实体都登记。结果是**两个实体都拿到这份观察的分数**——语义正确，实现绕。

SQL 版第一版把主键设成 `(token_id, doc_id)`，两个实体合并成一条：第二个实体拿双倍分，第一个一分没有。
修复是 `postings` 主键加入 `entity_name`，`df` 只按首次访问计数。

> 这就是"算法一字不动"的真实含义：它约束的不只是公式，还包括**那些看起来像 bug 但已经影响了输出的行为**。
> 想"顺手改正确"，结果就是搜索结果变了。

### 6. `BM25_K1 = 1.2 / BM25_B = 0.5`，不是教科书的 1.5 / 0.75

我的 `bm25Score()` 第一版凭记忆写了 1.5 / 0.75。如果没核对，**所有分数整体偏移、排序变化**，
而现有测试大概率仍然全绿——它们只验证"能不能搜到"，不验证"分数是多少"。
现在两个常量只在 `sqliteIndex.js` 定义一次，内存路径和 SQL 路径都从那里取。

### 7. `tokenizeQuery` 的 `return` 跳过了 n-gram 展开 —— 单字查询全部失效

```js
whitespaceTokens.forEach((token) => {
    if (token === fullQuery) return;      // 本意是跳过"重复添加"
    tokens.add(token);
    if (token.length >= 3) generateNGram(token, 2)...   // 一行都没跑
});
```

单 token 查询时 `token === fullQuery` 恒成立，整个查询只剩一个没切开的字符串；而索引是按**字段全文**建的，
这个干词在索引里不存在。倒排表自己给出了证据：

| 令牌 | 命中 |
|:---|:---|
| `t412318`（干词） | **0** |
| `t4123`（5 字符，超 4-gram 上限） | **0** |
| `4123`（4-gram） | 3 |
| `t4`（2-gram） | 3 |

**gram 全都在，只是没人去问。** 这张表把"索引坏了"和"查询不会用索引"分得干干净净。

### 8. 大小写只修了一半

索引构建不 lower，查询路径 lower。先修了构建侧，结果变成"索引全小写、查询还可能大写"——
`providedTokens` 这条预分词路径绕过了内部规范化。两处一起改才收口。

---

## 八、验证方法

### 一致性测试（`core/tests/test_sqlite_index.mjs`，16 项）

同一份 fixture 同时喂给内存路径和 SQL 路径，逐位比较：结果数、实体顺序、`normalizedScore`（1e-9 容差）、
命中的字段集合。覆盖共享 observation、penalty、bold 加权、指纹、重建幂等。

### 增量一致性测试（`core/tests/test_incremental_index.mjs`，15 项）

核心断言：**"增量更新后的索引" 必须与 "用新数据全量重建的索引" 给出完全相同的搜索结果。**
这是唯一能抓住"计数器漂移"这类错误的判据。

### 端到端判据（最强的一条）

```
写一个数据里根本不存在的词 → 搜它 → 必须搜得到
```

不靠日志、不靠 mode 字符串。日志说 `reused`、dirty 说 1、代码看着都对，只有"搜不到"这三个字是硬的。

---

## 九、已知限制

| 限制 | 影响 | 现状 |
|:---|:---|:---|
| 全量构建 5.0 s（改造前 1.07 s） | `git pull` 后第一次搜索会等 5 秒 | 未优化；可考虑分片构建或后台预热 |
| 索引 61.8 MB（数据 1.95 MB） | 磁盘占用 31 倍 | 中文 n-gram 三层的固有代价，非存储浪费 |
| `dirty` 上限 200 个实体 | 超过则退回全量 | 未实测临界点 |
| 写入后依赖 500 ms 去抖定时器 | 写完立刻搜，可能命中旧索引 | `ensureIndex()` 会强制等待，但有额外延迟 |
| `getIndexSize()` 在 SQL 模式下报 0 B | 日志误导 | 已知显示缺陷，不影响行为 |

---

## 十、结论

1. **索引持久化的收益对象是 CLI 场景**。MCP 常驻模式下进程一直活着，索引只建一次，这个方案收益接近零。
2. **收益来自"跳过重建"，不是"省内存"**。39 MB 从堆里消失是附带效果，真正省的是 1,067 ms 的 CPU。
3. **读路径快 360 倍、写后重建快 37 倍、全量构建慢 4.7 倍**——这三句话必须一起说，单独说任何一句都是误导。
4. **所有性能问题都先算比值再动手**。全量每 doc 0.64 ms、增量每 doc 73 ms，这个比值本身就是答案；
   在看见它之前，我为"事务粒度"这个错误方向写完了一整套代码，测出来是零收益。
