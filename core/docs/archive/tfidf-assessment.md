# TF-IDF增强检索评估 - MemFS项目

## 执行摘要

**项目状态**: ✅ 高度可行  
**推荐方案**: 轻量自定义实现  
**预估工作量**: 2-3天  
**预期收益**: 显著提升搜索相关性排序质量

---

## 一、项目现状分析

### 1.1 当前搜索实现

**MemFS现有搜索架构：**

| 组件 | 状态 | 说明 |
|------|------|------|
| 主文件 | `index.js` | 约1500行，单一模块 |
| 依赖库 | 已导入Fuse.js | 但实际使用简单关键词匹配 |
| 存储格式 | JSONL | 每行一个JSON对象 |
| 搜索方法 | `searchNode()` | 第834-945行 |
| 匹配算法 | 字符串包含 | 无相关性排序 |

**当前搜索逻辑：**

```javascript
// 第838-850行：简单关键词解析和匹配
const keywords = query.split(/\s+/).filter(k => k.length >= 2);

// 简单包含检查，无权重概念
if (keywords.some(kw => content.toLowerCase().includes(kw.toLowerCase()))) {
    isRelevant = true;
}
```

**核心问题：**
1. ❌ 无相关性排序（所有匹配结果同等对待）
2. ❌ 无法识别文档中的重要词汇
3. ❌ 长文档和短文档权重相同
4. ❌ 未利用已导入的Fuse.js
5. ❌ 多关键词处理简单，无语义权重

### 1.2 数据结构

```json
{
  "entities": [
    {
      "name": "实体名称",
      "entityType": "类型",
      "definition": "定义内容",
      "definitionSource": "来源",
      "observationIds": [1, 2, 3]
    }
  ],
  "observations": [
    { "id": 1, "content": "观察内容", "createdAt": "时间戳" }
  ],
  "relations": [...],
  "definitions": [...]
}
```

**可索引文本字段：**
- `entity.name`（实体名称）
- `entity.entityType`（实体类型）
- `entity.definition`（实体定义）
- `observation.content`（观察内容）

---

## 二、TF-IDF方案评估

### 2.1 可选方案对比

| 方案 | 包名 | 优点 | 缺点 | 推荐度 |
|------|------|------|------|--------|
| **方案A：自定义实现** | 零依赖 | 完全可控、轻量、易定制 | 需要自己维护 | ⭐⭐⭐⭐⭐ |
| 方案B：tiny-tfidf | `tiny-tfidf` | 零依赖、教学用途 | 无增量更新、不适合生产 | ⭐⭐⭐ |
| 方案C：natural | `natural` | 功能全面、活跃维护 | 体积大(~1MB)、过度设计 | ⭐⭐⭐⭐ |
| 方案D：js-search | `js-search` | 86个依赖、客户端友好 | 主要是客户端、文档稀疏 | ⭐⭐ |

### 2.2 方案A详细评估（推荐）

**为何选择轻量自定义实现：**

```
MemFS数据规模估计:
├── 小型: 100实体 + 500观察 = ~600文档
├── 中型: 1000实体 + 5000观察 = ~6000文档
└── 大型: 10000实体 + 50000观察 = ~60000文档
```

**对于上述规模，自定义实现完全足够：**

| 指标 | 预期表现 | 说明 |
|------|----------|------|
| 索引构建时间 | < 100ms | 对于中型数据集 |
| 单次查询时间 | < 10ms | 毫秒级响应 |
| 内存占用 | < 10MB | 纯内存运行 |
| 代码复杂度 | ~300行 | 单一模块 |

---

## 三、详细设计方案

### 3.1 架构设计

```
MemFS/
├── index.js                      # 现有主文件
├── src/                          # 新增源代码目录
│   └── tfidf/
│       ├── index.js             # 主入口，导出TfIdfSearcher
│       ├── tokenizer.js         # 中英文分词器
│       ├── indexer.js           # TF-IDF索引构建器
│       ├── scorer.js            # 相关性评分计算
│       └── merger.js            # 多字段结果合并
└── tests/
    └── tfidf.test.js            # 单元测试
```

### 3.2 核心类设计

#### Tokenizer（分词器）

```javascript
// src/tfidf/tokenizer.js

/**
 * 轻量级中英文分词器
 * 支持：
 * - 英文单词分隔
 * - 中文分词（简单N-gram）
 * - 停用词过滤
 * - 特殊字符清理
 */

const CHINESE_STOPWORDS = new Set([
    '的', '了', '在', '是', '我', '有', '和', '就',
    '不', '人', '都', '一', '一个', '上', '也', '很',
    '到', '说', '要', '去', '你', '会', '着', '没有',
    '看', '好', '自己', '这', '那', '么', '她', '他'
]);

const ENGLISH_STOPWORDS = new Set([
    'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be',
    'been', 'being', 'have', 'has', 'had', 'do', 'does',
    'did', 'will', 'would', 'could', 'should', 'may',
    'might', 'must', 'shall', 'can', 'need', 'dare',
    'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by',
    'from', 'as', 'into', 'through', 'during', 'before',
    'after', 'above', 'below', 'between', 'under',
    'and', 'but', 'or', 'nor', 'so', 'yet', 'both'
]);

export class Tokenizer {
    constructor(options = {}) {
        this.options = {
            minLength: options.minLength || 2,
            maxLength: options.maxLength || 50,
            removeNumbers: options.removeNumbers || false,
            lowercase: options.lowercase !== false,
            ...options
        };
    }
    
    /**
     * 主分词方法
     * @param {string} text - 输入文本
     * @returns {string[]} 分词后的词数组
     */
    tokenize(text) {
        if (!text || typeof text !== 'string') {
            return [];
        }
        
        let tokens = [];
        
        // 1. 中文分词（N-gram 2-4字符）
        const chineseTokens = this.tokenizeChinese(text);
        tokens.push(...chineseTokens);
        
        // 2. 英文分词
        const englishTokens = this.tokenizeEnglish(text);
        tokens.push(...englishTokens);
        
        // 3. 过滤
        tokens = tokens
            .filter(token => this.filterToken(token))
            .filter(token => this.options.lowercase ? token === token.toLowerCase() : true);
        
        // 4. 去重
        return [...new Set(tokens)];
    }
    
    /**
     * 中文N-gram分词
     * 简单实现：提取2-4字符的连续中文字符串
     */
    tokenizeChinese(text) {
        const tokens = [];
        
        // 提取纯中文段落
        const chineseParagraphs = text.match(/[\u4e00-\u9fa5]+/g) || [];
        
        chineseParagraphs.forEach(paragraph => {
            // N-gram: 2-4字符窗口
            for (let i = 0; i < paragraph.length; i++) {
                for (let n = 2; n <= 4 && i + n <= paragraph.length; n++) {
                    const token = paragraph.substring(i, i + n);
                    if (!CHINESE_STOPWORDS.has(token)) {
                        tokens.push(token);
                    }
                }
            }
        });
        
        return tokens;
    }
    
    /**
     * 英文分词
     * 使用正则表达式提取单词
     */
    tokenizeEnglish(text) {
        return text
            .toLowerCase()
            .replace(/[^\w\s]/g, ' ')
            .split(/\s+/)
            .filter(word => word.length >= this.options.minLength)
            .filter(word => !ENGLISH_STOPWORDS.has(word))
            .filter(word => !/^\d+$/.test(word)); // 过滤纯数字
    }
    
    /**
     * 基础过滤
     */
    filterToken(token) {
        if (!token || typeof token !== 'string') {
            return false;
        }
        
        // 长度检查
        if (token.length < this.options.minLength) {
            return false;
        }
        if (token.length > this.options.maxLength) {
            return false;
        }
        
        // 数字过滤
        if (this.options.removeNumbers && /^\d+$/.test(token)) {
            return false;
        }
        
        return true;
    }
    
    /**
     * 批量分词
     */
    tokenizeAll(texts) {
        return texts.map(text => ({
            text,
            tokens: this.tokenize(text)
        }));
    }
}
```

#### TfIdfIndexer（索引构建器）

```javascript
// src/tfidf/indexer.js

import { Tokenizer } from './tokenizer.js';

/**
 * TF-IDF索引构建器
 * 
 * 核心功能：
 * 1. 文档向量化
 * 2. IDF预计算
 * 3. TF-IDF查询
 * 4. 相关性排序
 */
export class TfIdfIndexer {
    constructor(options = {}) {
        this.tokenizer = new Tokenizer(options.tokenizer);
        
        this.options = {
            // 评分权重配置
            nameWeight: options.nameWeight || 3.0,      // 实体名称权重
            typeWeight: options.typeWeight || 2.0,      // 实体类型权重
            definitionWeight: options.definitionWeight || 1.5, // 定义权重
            observationWeight: options.observationWeight || 1.0, // 观察权重
            
            // 搜索配置
            topK: options.topK || 20,                   // 返回结果数量
            minScore: options.minScore || 0.01,          // 最小分数阈值
            
            // IDF配置
            smoothIDF: options.smoothIDF !== false,     // 平滑IDF
            ...options
        };
        
        // 存储结构
        this.documents = new Map();      // docId -> { type, originalId, content, tokens }
        this.idfCache = new Map();       // term -> idf value
        this.termDocFrequency = new Map(); // term -> 包含该词的文档数
        
        // 统计信息
        this.stats = {
            totalDocuments: 0,
            totalTerms: new Set(),
            buildTime: 0
        };
    }
    
    /**
     * 添加文档到索引
     * @param {string} docId - 文档唯一标识 (格式: "entity:name" 或 "observation:1")
     * @param {string} content - 文档内容
     * @param {string} type - 文档类型 ('entity', 'observation', 'definition')
     * @param {number} [originalId] - 原始ID（用于关联）
     */
    addDocument(docId, content, type = 'general', originalId = null) {
        const tokens = this.tokenizer.tokenize(content);
        
        this.documents.set(docId, {
            docId,
            type,
            originalId,
            content,
            tokens: [...new Set(tokens)], // 去重
            length: tokens.length
        });
        
        // 更新词频统计
        const uniqueTokens = new Set(tokens);
        uniqueTokens.forEach(term => {
            this.termDocFrequency.set(
                term,
                (this.termDocFrequency.get(term) || 0) + 1
            );
            this.stats.totalTerms.add(term);
        });
        
        this.stats.totalDocuments++;
        
        // 清除IDF缓存（需要重新计算）
        this.idfCache.clear();
    }
    
    /**
     * 批量添加文档
     */
    addDocuments(documents) {
        documents.forEach(doc => {
            this.addDocument(doc.id, doc.content, doc.type, doc.originalId);
        });
    }
    
    /**
     * 计算IDF值
     * @param {string} term - 词汇
     * @returns {number} IDF值
     */
    calculateIDF(term) {
        const n_t = this.termDocFrequency.get(term) || 0;
        const N = this.stats.totalDocuments;
        
        if (this.options.smoothIDF) {
            // 平滑IDF: log(N / (n_t + 1)) + 1
            return Math.log((N + 1) / (n_t + 1)) + 1;
        } else {
            // 标准IDF: log(N / n_t)
            if (n_t === 0) return 0;
            return Math.log(N / n_t);
        }
    }
    
    /**
     * 获取缓存的IDF值
     */
    getIDF(term) {
        if (!this.idfCache.has(term)) {
            this.idfCache.set(term, this.calculateIDF(term));
        }
        return this.idfCache.get(term);
    }
    
    /**
     * 计算词汇在文档中的TF-IDF值
     * @param {string} term - 词汇
     * @param {string} docId - 文档ID
     * @returns {number} TF-IDF值
     */
    getTfIdf(term, docId) {
        const doc = this.documents.get(docId);
        if (!doc || doc.length === 0) return 0;
        
        // TF: 词频 / 文档总词数
        const termCount = doc.tokens.filter(t => t === term).length;
        const tf = termCount / doc.length;
        
        // IDF
        const idf = this.getIDF(term);
        
        return tf * idf;
    }
    
    /**
     * 计算文档的权重因子
     * 用于平衡不同类型字段的重要性
     */
    getDocumentWeight(docId) {
        const doc = this.documents.get(docId);
        if (!doc) return 1.0;
        
        switch (doc.type) {
            case 'entity':
                return this.options.nameWeight;
            case 'type':
                return this.options.typeWeight;
            case 'definition':
                return this.options.definitionWeight;
            case 'observation':
                return this.options.observationWeight;
            default:
                return 1.0;
        }
    }
    
    /**
     * 搜索查询
     * @param {string} query - 查询文本
     * @param {Object} [options] - 搜索选项
     * @returns {Array} 排序后的结果
     */
    search(query, options = {}) {
        const {
            topK = this.options.topK,
            types = null,  // 过滤类型
            minScore = this.options.minScore
        } = options;
        
        const queryTokens = this.tokenizer.tokenize(query);
        
        if (queryTokens.length === 0) {
            return [];
        }
        
        // 计算每个文档的得分
        const scores = new Map();
        
        this.documents.forEach((doc, docId) => {
            // 类型过滤
            if (types && !types.includes(doc.type)) {
                return;
            }
            
            let score = 0;
            
            // 计算TF-IDF得分
            queryTokens.forEach(term => {
                const tfIdf = this.getTfIdf(term, docId);
                const weight = this.getDocumentWeight(docId);
                score += tfIdf * weight;
            });
            
            // 应用文档长度归一化
            const lengthNorm = 1 / Math.sqrt(doc.length + 1);
            score *= lengthNorm;
            
            if (score >= minScore) {
                scores.set(docId, score);
            }
        });
        
        // 排序并返回Top-K
        return Array.from(scores.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, topK)
            .map(([docId, score]) => ({
                docId,
                score,
                normalizedScore: this.normalizeScore(score, scores.values()),
                document: this.documents.get(docId),
                matchedTerms: queryTokens.filter(term => 
                    this.documents.get(docId).tokens.includes(term)
                )
            }));
    }
    
    /**
     * 归一化分数到0-1范围
     */
    normalizeScore(score, allScores) {
        const scores = Array.from(allScores);
        const maxScore = Math.max(...scores);
        const minScore = Math.min(...scores);
        
        if (maxScore === minScore) return 1;
        return (score - minScore) / (maxScore - minScore);
    }
    
    /**
     * 获取索引统计信息
     */
    getStats() {
        return {
            totalDocuments: this.stats.totalDocuments,
            uniqueTerms: this.stats.totalTerms.size,
            averageDocLength: this.stats.totalTerms.size / this.stats.totalDocuments,
            idfCacheSize: this.idfCache.size,
            ...this.options
        };
    }
    
    /**
     * 序列化索引（可选：持久化）
     */
    toJSON() {
        return {
            documents: Array.from(this.documents.entries()),
            termDocFrequency: Array.from(this.termDocFrequency.entries()),
            stats: this.stats,
            options: this.options
        };
    }
    
    /**
     * 从JSON加载索引
     */
    static fromJSON(json) {
        const indexer = new TfIdfIndexer(json.options);
        json.documents.forEach(([id, doc]) => {
            indexer.documents.set(id, doc);
        });
        json.termDocFrequency.forEach(([term, freq]) => {
            indexer.termDocFrequency.set(term, freq);
        });
        indexer.stats = json.stats;
        return indexer;
    }
}
```

### 3.3 与现有系统集成

#### 增强搜索服务

```javascript
// src/tfidf/enhancedSearch.js

import { TfIdfIndexer } from './indexer.js';

/**
 * TF-IDF增强搜索服务
 * 与MemFS KnowledgeGraphManager集成
 */
export class EnhancedSearchService {
    constructor(knowledgeGraphManager) {
        this.manager = knowledgeGraphManager;
        this.indexer = new TfIdfIndexer({
            nameWeight: 3.0,
            typeWeight: 2.0,
            definitionWeight: 1.5,
            observationWeight: 1.0
        });
        
        this.isIndexed = false;
        this.lastBuildTime = null;
    }
    
    /**
     * 构建全文索引
     * 从KnowledgeGraphManager加载数据并建立索引
     */
    async buildIndex() {
        const startTime = Date.now();
        
        const graph = await this.manager.loadGraph();
        
        // 1. 索引实体名称
        graph.entities.forEach(entity => {
            this.indexer.addDocument(
                `entity:${entity.name}`,
                entity.name,
                'entity',
                entity.name
            );
        });
        
        // 2. 索引实体类型
        graph.entities.forEach(entity => {
            if (entity.entityType) {
                this.indexer.addDocument(
                    `type:${entity.name}`,
                    entity.entityType,
                    'type',
                    entity.name
                );
            }
        });
        
        // 3. 索引定义
        graph.entities.forEach(entity => {
            if (entity.definition) {
                this.indexer.addDocument(
                    `definition:${entity.name}`,
                    entity.definition,
                    'definition',
                    entity.name
                );
            }
        });
        
        // 4. 索引观察内容
        graph.observations.forEach(obs => {
            this.indexer.addDocument(
                `observation:${obs.id}`,
                obs.content,
                'observation',
                obs.id
            );
        });
        
        this.isIndexed = true;
        this.lastBuildTime = Date.now() - startTime;
        
        console.error(`[TF-IDF] Index built: ${this.indexer.getStats().totalDocuments} docs in ${this.lastBuildTime}ms`);
    }
    
    /**
     * 重建索引（数据变化后调用）
     */
    async rebuildIndex() {
        this.indexer = new TfIdfIndexer();
        this.isIndexed = false;
        await this.buildIndex();
    }
    
    /**
     * 增量更新索引
     * 当添加/修改/删除实体或观察时调用
     */
    async updateDocument(docId, content, type) {
        if (this.isIndexed) {
            this.indexer.addDocument(docId, content, type);
        }
    }
    
    /**
     * 搜索方法
     * @param {string} query - 查询文本
     * @param {Object} options - 搜索选项
     */
    async search(query, options = {}) {
        const {
            useTfIdf = true,
            useFuzzy = true,
            topK = options.topK || 20,
            includeObservations = true
        } = options;
        
        // 确保索引已构建
        if (!this.isIndexed) {
            await this.buildIndex();
        }
        
        // TF-IDF搜索
        if (useTfIdf) {
            const results = this.indexer.search(query, {
                topK: topK * 2,  // 多取一些用于后续合并
                minScore: 0.01
            });
            
            // 按实体聚合结果
            const entityScores = new Map();
            
            results.forEach(result => {
                const [type, originalId] = result.docId.split(':');
                
                if (!entityScores.has(originalId)) {
                    entityScores.set(originalId, {
                        entityName: originalId,
                        totalScore: 0,
                        matches: [],
                        matchTypes: new Set()
                    });
                }
                
                const entry = entityScores.get(originalId);
                entry.totalScore += result.score;
                entry.matches.push({
                    field: type,
                    score: result.score,
                    matchedTerms: result.matchedTerms
                });
                entry.matchTypes.add(type);
            });
            
            // 转换为最终格式
            const finalResults = Array.from(entityScores.values())
                .map(entry => ({
                    entityName: entry.entityName,
                    relevanceScore: entry.totalScore,
                    matchCount: entry.matches.length,
                    matchTypes: Array.from(entry.matchTypes),
                    topMatches: entry.matches
                        .sort((a, b) => b.score - a.score)
                        .slice(0, 3)
                }))
                .sort((a, b) => b.relevanceScore - a.relevanceScore)
                .slice(0, topK);
            
            return {
                query,
                totalResults: finalResults.length,
                searchTime: Date.now() - startTime,
                results: finalResults
            };
        }
        
        // 回退到简单搜索
        return this.manager.searchNode(query);
    }
    
    /**
     * 获取搜索服务状态
     */
    getStatus() {
        return {
            isIndexed: this.isIndexed,
            lastBuildTime: this.lastBuildTime,
            stats: this.isIndexed ? this.indexer.getStats() : null
        };
    }
}
```

---

## 四、性能优化策略

### 4.1 缓存策略

```javascript
// 内存缓存配置
const CACHE_CONFIG = {
    idfCache: {
        maxSize: 10000,  // 最大缓存词数
        ttl: 3600000,    // 1小时过期
        strategy: 'lru' // 最近最少使用
    },
    resultCache: {
        maxSize: 100,    // 最多缓存100个查询结果
        ttl: 60000,      // 1分钟过期
        maxQueryLength: 100
    }
};
```

### 4.2 增量更新

```javascript
class IncrementalIndexer {
    constructor() {
        this.pendingUpdates = [];
        this.batchSize = 10;
        this.flushInterval = 5000; // 5秒批量刷新
    }
    
    addDocument(docId, content, type) {
        this.pendingUpdates.push({ docId, content, type, type: 'add' });
        
        if (this.pendingUpdates.length >= this.batchSize) {
            this.flush();
        }
    }
    
    deleteDocument(docId) {
        this.pendingUpdates.push({ docId, type: 'delete' });
    }
    
    flush() {
        // 批量处理更新
        this.pendingUpdates.forEach(update => {
            if (update.type === 'add') {
                this.indexer.addDocument(update.docId, update.content, update.docType);
            } else if (update.type === 'delete') {
                this.indexer.deleteDocument(update.docId);
            }
        });
        
        this.pendingUpdates = [];
    }
}
```

### 4.3 分块处理（大文档优化）

```javascript
async function buildIndexInChunks(documents, chunkSize = 1000) {
    const indexer = new TfIdfIndexer();
    
    for (let i = 0; i < documents.length; i += chunkSize) {
        const chunk = documents.slice(i, i + chunkSize);
        
        // 使用setTimeout让出主线程
        await new Promise(resolve => setTimeout(resolve, 0));
        
        chunk.forEach(doc => {
            indexer.addDocument(doc.id, doc.content, doc.type);
        });
        
        console.error(`Indexed ${Math.min(i + chunkSize, documents.length)} / ${documents.length}`);
    }
    
    return indexer;
}
```

---

## 五、实施路线图

### Phase 1：核心实现（1天）

- [ ] 创建 `src/tfidf/` 目录结构
- [ ] 实现 `tokenizer.js`（中英文分词）
- [ ] 实现 `indexer.js`（TF-IDF计算）
- [ ] 编写单元测试（覆盖率>80%）
- [ ] 性能基准测试（<100ms构建，<10ms查询）

### Phase 2：集成（0.5天）

- [ ] 修改 `KnowledgeGraphManager`
- [ ] 添加 `enhancedSearchService`
- [ ] 集成到 `searchNode()` 方法
- [ ] 向后兼容（保留简单搜索作为回退）
- [ ] 更新文档和README

### Phase 3：优化（0.5天）

- [ ] 添加查询结果缓存
- [ ] 实现增量更新
- [ ] Web Worker支持（大文档）
- [ ] 搜索结果高亮
- [ ] 高级查询语法（AND/OR/NOT）

---

## 六、风险与缓解

| 风险 | 可能性 | 影响 | 缓解措施 |
|------|--------|------|----------|
| 内存溢出 | 低 | 高 | 分块处理、惰性计算 |
| 构建时间过长 | 中 | 中 | 增量更新、Web Worker |
| 搜索质量差 | 中 | 中 | 混合搜索（TF-IDF + Fuse.js） |
| 向后兼容问题 | 低 | 高 | 回退机制、完整测试 |

---

## 七、最终建议

### 推荐方案：轻量自定义实现

**理由：**
1. ✅ 完全可控（代码质量、性能、功能）
2. ✅ 零额外依赖（不需要添加npm包）
3. ✅ 适合MemFS数据规模（小规模本地使用）
4. ✅ 可与现有Fuse.js无缝集成（混合搜索）
5. ✅ 学习曲线低，维护成本小
6. ✅ 代码量可控（预计300-500行）

### 预期收益

| 方面 | 当前状态 | 实施后 |
|------|----------|--------|
| 搜索相关性 | 无排序 | 高相关性优先 |
| 多关键词处理 | 简单包含 | 加权得分 |
| 用户体验 | 一般 | 显著提升 |
| 代码质量 | 单文件1500+行 | 模块化重构 |

### 下一步

1. ✅ 确认方案（本文档）
2. ⏳ 详细任务分解（需用户确认）
3. ⏳ 开始实现
4. ⏳ 测试验证
5. ⏳ 部署上线

---

## 附录A：TF-IDF公式详解

### A.1 词频（TF）

$$TF(t, d) = \frac{词t在文档d中出现的次数}{文档d的总词数}$$

或使用对数平滑：

$$TF(t, d) = \log(1 + \frac{词t在文档d中出现的次数}{文档d的总词数})$$

### A.2 逆文档频率（IDF）

$$IDF(t, D) = \log\frac{文档总数}{包含词t的文档数}$$

使用平滑避免除零：

$$IDF(t, D) = \log\frac{N + 1}{n_t + 1} + 1$$

### A.3 TF-IDF

$$TF\text{-}IDF(t, d, D) = TF(t, d) \times IDF(t, D)$$

### A.4 余弦相似度（可选）

$$\cos(\theta) = \frac{A \cdot B}{|A| \times |B|}$$

---

## 附录B：替代方案对比

### B.1 npm包对比

| 包名 | 大小 | 最后更新 | 依赖数 | 推荐场景 |
|------|------|----------|--------|----------|
| tfidf | 轻量 | 11年前 | 0 | 不推荐 |
| node-tfidf | 轻量 | 10年前 | 0 | 不推荐 |
| tiny-tfidf | 极轻 | 2个月 | 0 | 原型/教学 |
| natural | 中等 | 活跃 | 多 | 高级NLP功能 |
| js-search | 中等 | 3年前 | 1 | 客户端搜索 |
| **自定义** | **可控** | **持续** | **0** | **生产使用** |

### B.2 方案特性对比

| 特性 | 自定义 | tiny-tfidf | natural |
|------|--------|------------|---------|
| 增量更新 | ✅ | ❌ | ✅ |
| 中文支持 | ✅ | ❌ | ❌ |
| 定制权重 | ✅ | ⚠️ | ✅ |
| 余弦相似度 | ✅需实现 | ⚠️需实现 | ✅ |
| 维护成本 | 低 | 低 | 中 |
| 体积 | 可控 | 极小 | ~1MB |
