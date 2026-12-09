# SearchNode TF-IDF + Fuse.js 混合搜索实现

## 需求分析

### 用户要求

1. **混合搜索**：natural (TF-IDF) + Fuse.js
2. **basicFetch 参数**：
   - `basicFetch=true`：使用传统关键词匹配
   - `basicFetch=false` 或未指定：使用混合搜索
3. **权重分配**：
   - TF-IDF：主要排序依据（权重更高）
   - Fuse.js：辅助（权重更低，主要容忍拼写错误）
4. **核心目标**：控制返回数据量为主

### 当前实现分析

```javascript
// 当前searchNode特点：
// 1. 简单关键词匹配（字符串包含）
// 2. 无相关性排序
// 3. 无模糊匹配
// 4. 返回所有匹配实体（可能过多）
```

---

## 设计方案

### 架构图

```
┌─────────────────────────────────────────────────────────────────────┐
│                        searchNode(query, options)                    │
├─────────────────────────────────────────────────────────────────────┤
│                                                                      │
│   options.basicFetch = true?                                        │
│   ┌──────────────────────────────┐                                  │
│   │     traditionalSearch()      │  传统关键词匹配                    │
│   │     (保持现有逻辑)          │  - 快速                           │
│   │                              │  - 精确匹配                       │
│   └──────────────────────────────┘                                  │
│                                                                      │
│   ┌──────────────────────────────────────────────────────────────┐   │
│   │                    hybridSearch()                           │   │
│   │                                                              │   │
│   │   ┌──────────────┐  ┌──────────────┐  ┌──────────────┐   │   │
│   │   │  TF-IDF搜索  │  │ Fuse.js搜索  │  │   分数融合   │   │   │
│   │   │  (权重0.7)   │→ │ (权重0.3)   │→ │  (加权平均)  │   │   │
│   │   │  主要排序    │  │ 模糊匹配    │  │  最终排名    │   │   │
│   │   └──────────────┘  └──────────────┘  └──────────────┘   │   │
│   │                                                              │   │
│   └──────────────────────────────────────────────────────────────┘   │
│                                                                      │
└─────────────────────────────────────────────────────────────────────┘
```

### 参数设计

```javascript
// 新增参数
const searchOptions = {
    query: string,           // 查询字符串（必需）
    basicFetch: boolean,     // true=传统匹配，false/未指定=混合搜索
    limit: number,           // 限制返回实体数量（默认15）
    includeObservations: boolean, // 是否返回匹配的观察（默认true）
    time: boolean,          // 是否包含时间戳（默认false）
    // 以下为混合搜索专用
    tfidfWeight: number,     // TF-IDF权重（默认0.7）
    fuzzyThreshold: number,  // Fuse.js模糊阈值（默认0.4）
    minScore: number        // 最小分数阈值（默认0.01）
};
```

### 权重分配策略

| 搜索类型 | 权重 | 用途 | 调整方式 |
|----------|------|------|----------|
| **TF-IDF** | **0.7** | 主要排序依据 | 关键词相关性 |
| **Fuse.js** | **0.3** | 模糊匹配补偿 | 容忍拼写错误 |

**为什么这样分配：**
1. TF-IDF 提供精确的词频-逆文档频率排序
2. Fuse.js 处理拼写错误、词序变化
3. TF-IDF 权重大头，保证主要排序质量

### 控制返回数据量策略

```javascript
// 策略1：硬性限制
const MAX_RESULTS = options.limit || 10;

// 策略2：分数阈值过滤
const MIN_SCORE = options.minScore || 0.01;
const results = allResults.filter(r => r.finalScore >= MIN_SCORE);

// 策略3：多级返回
return {
    results: topResults,           // Top-N 高分结果
    totalMatched: matchedCount,    // 总匹配数
    hasMore: matchedCount > topResults.length  // 是否有更多
};
```

---

## 核心代码设计

### 1. TF-IDF索引器（简化版，使用natural）

```javascript
// src/tfidf/naturalSearch.js

import natural from 'natural';

const TfIdf = natural.TfIdf;
const TfIdfSearcher = natural.TfIdfSearcher;

/**
 * TF-IDF搜索模块
 * 基于natural库，轻量级封装
 */
export class NaturalTfIdfSearcher {
    constructor(options = {}) {
        this.tfidf = new TfIdf();
        this.documents = new Map(); // docId -> { entityName, field, content }
        this.searcher = null;
        
        this.options = {
            // 字段权重
            fieldWeights: options.fieldWeights || {
                'name': 3.0,        // 实体名称权重最高
                'entityType': 2.0,   // 实体类型
                'definition': 1.5,   // 定义
                'observation': 1.0   // 观察
            },
            ...options
        };
    }
    
    /**
     * 构建索引
     */
    buildIndex(entities, observations) {
        // 清空现有索引
        this.tfidf = new TfIdf();
        this.documents.clear();
        
        let docIndex = 0;
        
        // 索引实体名称
        entities.forEach(entity => {
            const docId = `entity:${entity.name}:name`;
            this.tfidf.addDocument(entity.name, docId);
            this.documents.set(docId, {
                entityName: entity.name,
                field: 'name',
                original: entity
            });
            docIndex++;
        });
        
        // 索引实体类型
        entities.forEach(entity => {
            if (entity.entityType) {
                const docId = `entity:${entity.name}:type`;
                this.tfidf.addDocument(entity.entityType, docId);
                this.documents.set(docId, {
                    entityName: entity.name,
                    field: 'entityType',
                    original: entity
                });
                docIndex++;
            }
        });
        
        // 索引定义
        entities.forEach(entity => {
            if (entity.definition) {
                const docId = `entity:${entity.name}:definition`;
                this.tfidf.addDocument(entity.definition, docId);
                this.documents.set(docId, {
                    entityName: entity.name,
                    field: 'definition',
                    original: entity
                });
                docIndex++;
            }
        });
        
        // 索引观察内容
        const obsContentMap = new Map();
        observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });
        
        entities.forEach(entity => {
            (entity.observationIds || []).forEach(obsId => {
                const content = obsContentMap.get(obsId);
                if (content) {
                    const docId = `obs:${obsId}`;
                    this.tfidf.addDocument(content, docId);
                    this.documents.set(docId, {
                        entityName: entity.name,
                        field: 'observation',
                        observationId: obsId,
                        original: entity
                    });
                    docIndex++;
                }
            });
        });
        
        // 创建搜索器
        this.searcher = new TfIdfSearcher(this.tfidf, docIndex);
    }
    
    /**
     * 搜索
     */
    search(query, options = {}) {
        if (!this.searcher) {
            throw new Error('Index not built. Call buildIndex() first.');
        }
        
        const { topK = 100 } = options; // 先取更多，后面融合时再筛选
        
        // 使用natural搜索
        const rawResults = this.searcher.search(query, topK);
        
        // 按实体聚合分数
        const entityScores = new Map();
        
        rawResults.forEach(result => {
            const doc = this.documents.get(result.docId);
            if (!doc) return;
            
            const { entityName, field } = doc;
            
            if (!entityScores.has(entityName)) {
                entityScores.set(entityName, {
                    entityName,
                    totalScore: 0,
                    fieldScores: new Map()
                });
            }
            
            const entry = entityScores.get(entityName);
            
            // 应用字段权重
            const weight = this.options.fieldWeights[field] || 1.0;
            const weightedScore = result.score * weight;
            
            entry.totalScore += weightedScore;
            
            if (!entry.fieldScores.has(field)) {
                entry.fieldScores.set(field, {
                    field,
                    score: 0,
                    docId: result.docId
                });
            }
            
            const fieldEntry = entry.fieldScores.get(field);
            fieldEntry.score += weightedScore;
        });
        
        // 归一化分数
        const maxScore = Math.max(...Array.from(entityScores.values()).map(e => e.totalScore));
        const normalizedResults = Array.from(entityScores.values())
            .map(entry => ({
                entityName: entry.entityName,
                score: entry.totalScore,
                normalizedScore: maxScore > 0 ? entry.totalScore / maxScore : 0,
                matchedFields: Array.from(entry.fieldScores.values()).map(f => ({
                    field: f.field,
                    score: f.score
                }))
            }))
            .sort((a, b) => b.score - a.score);
        
        return normalizedResults;
    }
    
    /**
     * 获取统计信息
     */
    getStats() {
        return {
            totalDocuments: this.documents.size,
            fieldWeights: this.options.fieldWeights
        };
    }
}
```

### 2. Fuse.js 搜索器

```javascript
// src/tfidf/fuseSearch.js

import Fuse from 'fuse.js';

/**
 * Fuse.js 模糊搜索器
 */
export class FuseSearcher {
    constructor(options = {}) {
        this.fuse = null;
        
        this.options = {
            includeScore: true,
            threshold: options.threshold || 0.4,  // 较低的敏感度
            keys: [
                { name: 'name', weight: 3.0 },
                { name: 'entityType', weight: 2.0 },
                { name: 'definition', weight: 1.5 },
                { name: 'observations', weight: 1.0 }
            ],
            ...options
        };
    }
    
    /**
     * 构建索引
     */
    buildIndex(entities, observations) {
        const obsContentMap = new Map();
        observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });
        
        const documents = entities.map(entity => {
            const obsContents = (entity.observationIds || [])
                .map(id => obsContentMap.get(id))
                .filter(Boolean)
                .join(' ');
            
            return {
                name: entity.name,
                entityType: entity.entityType || '',
                definition: entity.definition || '',
                observations: obsContents,
                original: entity
            };
        });
        
        this.fuse = new Fuse(documents, this.options);
    }
    
    /**
     * 搜索
     */
    search(query, options = {}) {
        if (!this.fuse) {
            throw new Error('Index not built. Call buildIndex() first.');
        }
        
        const { topK = 100 } = options;
        
        const results = this.fuse.search(query)
            .slice(0, topK)
            .map(r => {
                // Fuse.js: score越小越好，转换为越大越好
                const invertedScore = 1 - r.score;
                
                return {
                    entityName: r.item.name,
                    score: invertedScore,
                    normalizedScore: 0, // 待归一化
                    matchedFields: this.extractMatchedFields(r)
                };
            });
        
        // 归一化
        const maxScore = Math.max(...results.map(r => r.score), 0.001);
        results.forEach(r => {
            r.normalizedScore = r.score / maxScore;
        });
        
        return results;
    }
    
    /**
     * 提取匹配的字段
     */
    extractMatchedFields(fuseResult) {
        const fields = [];
        const { matches = [] } = fuseResult;
        
        matches.forEach(match => {
            if (!fields.some(f => f.field === match.key)) {
                fields.push({
                    field: match.key,
                    score: 1 - match.score // 转换
                });
            }
        });
        
        return fields;
    }
    
    /**
     * 获取统计信息
     */
    getStats() {
        return {
            threshold: this.options.threshold,
            keys: this.options.keys
        };
    }
}
```

### 3. 混合搜索服务

```javascript
// src/tfidf/hybridSearchService.js

import { NaturalTfIdfSearcher } from './naturalSearch.js';
import { FuseSearcher } from './fuseSearch.js';

/**
 * 混合搜索服务
 * TF-IDF + Fuse.js 加权融合
 */
export class HybridSearchService {
    constructor(options = {}) {
        this.tfidfSearcher = new NaturalTfIdfSearcher({
            fieldWeights: {
                'name': 3.0,
                'entityType': 2.0,
                'definition': 1.5,
                'observation': 1.0
            }
        });
        
        this.fuseSearcher = new FuseSearcher({
            threshold: options.fuzzyThreshold || 0.4
        });
        
        this.options = {
            // 权重分配（核心需求：控制返回数据量为主）
            tfidfWeight: options.tfidfWeight || 0.7,  // 主要排序
            fuzzyWeight: options.fuzzyWeight || 0.3,   // 辅助
            
            // 返回限制
            limit: options.limit || 10,
            minScore: options.minScore || 0.01,
            
            ...options
        };
        
        this.isIndexed = false;
        this.lastBuildTime = null;
    }
    
    /**
     * 构建索引
     */
    async buildIndex(entities, observations) {
        const startTime = Date.now();
        
        this.tfidfSearcher.buildIndex(entities, observations);
        this.fuseSearcher.buildIndex(entities, observations);
        
        this.lastBuildTime = Date.now() - startTime;
        this.isIndexed = true;
        
        return {
            tfidfStats: this.tfidfSearcher.getStats(),
            fuseStats: this.fuseSearcher.getStats(),
            buildTime: this.lastBuildTime
        };
    }
    
    /**
     * 混合搜索
     */
    search(query, options = {}) {
        if (!this.isIndexed) {
            throw new Error('Index not built. Call buildIndex() first.');
        }
        
        const {
            limit = this.options.limit,
            minScore = this.options.minScore,
            tfidfWeight = this.options.tfidfWeight,
            fuzzyWeight = this.options.fuzzyWeight
        } = options;
        
        // 1. 并行执行两种搜索
        const tfidfResults = this.tfidfSearcher.search(query, { topK: limit * 3 });
        const fuseResults = this.fuseSearcher.search(query, { topK: limit * 3 });
        
        // 2. 创建查询表
        const tfidfMap = new Map(tfidfResults.map(r => [r.entityName, r]));
        const fuseMap = new Map(fuseResults.map(r => [r.entityName, r]));
        
        // 3. 收集所有实体
        const allEntities = new Set([
            ...tfidfMap.keys(),
            ...fuseMap.keys()
        ]);
        
        // 4. 分数融合
        const fusedResults = [];
        
        allEntities.forEach(entityName => {
            const tfidf = tfidfMap.get(entityName) || { score: 0, normalizedScore: 0 };
            const fuse = fuseMap.get(entityName) || { score: 0, normalizedScore: 0 };
            
            // 加权平均
            const finalScore = 
                tfidfWeight * tfidf.normalizedScore + 
                fuzzyWeight * fuse.normalizedScore;
            
            // 收集匹配的字段
            const matchedFields = new Map();
            
            (tfidf.matchedFields || []).forEach(f => {
                matchedFields.set(f.field, f);
            });
            
            (fuse.matchedFields || []).forEach(f => {
                if (matchedFields.has(f.field)) {
                    const existing = matchedFields.get(f.field);
                    existing.score = Math.max(existing.score, f.score);
                } else {
                    matchedFields.set(f.field, f);
                }
            });
            
            fusedResults.push({
                entityName,
                score: finalScore,
                tfidfScore: tfidf.normalizedScore,
                fuzzyScore: fuse.normalizedScore,
                matchedFields: Array.from(matchedFields.values())
            });
        });
        
        // 5. 过滤和排序
        const filteredResults = fusedResults
            .filter(r => r.score >= minScore)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        
        // 6. 返回结构化结果
        return {
            query,
            results: filteredResults.map(r => ({
                entityName: r.entityName,
                relevanceScore: r.score,
                tfidfContribution: r.tfidfScore * tfidfWeight,
                fuzzyContribution: r.fuzzyScore * fuzzyWeight,
                matchedFields: r.matchedFields
            })),
            stats: {
                totalCandidates: allEntities.size,
                returnedCount: filteredResults.length,
                tfidfWeight,
                fuzzyWeight,
                limit,
                minScore
            },
            debug: {
                tfidfTop: tfidfResults.slice(0, 3).map(r => ({
                    entity: r.entityName,
                    score: r.normalizedScore
                })),
                fuseTop: fuseResults.slice(0, 3).map(r => ({
                    entity: r.entityName,
                    score: r.normalizedScore
                }))
            }
        };
    }
    
    /**
     * 获取服务状态
     */
    getStatus() {
        return {
            isIndexed: this.isIndexed,
            lastBuildTime: this.lastBuildTime,
            options: this.options
        };
    }
}
```

### 4. 传统搜索（保持现有逻辑）

```javascript
// src/tfidf/traditionalSearch.js

/**
 * 传统关键词搜索
 * 保持现有逻辑完全不变，作为回退
 */
export class TraditionalSearcher {
    constructor(options = {}) {
        this.options = {
            maxRelations: options.maxRelations || 20,
            ...options
        };
    }
    
    /**
     * 搜索
     */
    search(query, graph, options = {}) {
        const { time = false, includeObservations = true } = options;
        
        // 完全复制现有逻辑
        const keywords = query.split(/\s+/).filter(k => k.length >= 2);
        
        // Create observation content lookup
        const obsContentMap = new Map();
        graph.observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });
        
        // Helper: check if content contains any keyword
        const containsKeyword = (content) => {
            if (!content) return false;
            return keywords.some(kw => content.toLowerCase().includes(kw.toLowerCase()));
        };
        
        // Filter entities by relevance
        const relevantEntities = [];
        const entityObservationMap = new Map();
        
        for (const entity of graph.entities) {
            let isRelevant = false;
            const relevantObsIds = [];
            
            // Check entity name
            if (keywords.some(kw => entity.name.toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check entityType
            if (!isRelevant && entity.entityType && 
                keywords.some(kw => entity.entityType.toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check definition
            if (!isRelevant && entity.definition && 
                keywords.some(kw => (entity.definition || "").toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check observations
            const entityObs = (entity.observationIds || [])
                .map(id => ({ id, content: obsContentMap.get(id) }))
                .filter(o => o.content !== undefined);
            
            for (const obs of entityObs) {
                if (containsKeyword(obs.content)) {
                    if (!isRelevant) isRelevant = true;
                    relevantObsIds.push(obs.id);
                }
            }
            
            if (isRelevant) {
                relevantEntities.push(entity);
                entityObservationMap.set(entity.name, relevantObsIds);
            }
        }
        
        // Collect relevant observations
        const relevantObservationIds = new Set();
        relevantEntities.forEach(entity => {
            const obs = (entity.observationIds || []).map(id => ({ id, content: obsContentMap.get(id) }));
            for (const o of obs) {
                if (containsKeyword(o.content)) {
                    relevantObservationIds.add(o.id);
                }
            }
        });
        
        const relevantObservations = Array.from(relevantObservationIds)
            .map(id => {
                const obs = graph.observations.find(o => o.id === id);
                return obs ? {
                    id: obs.id,
                    content: obs.content,
                    createdAt: time ? (obs.createdAt || null) : null
                } : null;
            })
            .filter(o => o !== null);
        
        // Filter relations
        const cleanRelations = graph.relations
            .filter(r => 
                relevantEntities.some(e => e.name === r.from) && 
                relevantEntities.some(e => e.name === r.to)
            )
            .slice(0, this.options.maxRelations)
            .map(r => ({
                from: r.from,
                to: r.to,
                relationType: r.relationType
            }));
        
        // Clean entities
        const cleanedEntities = relevantEntities.map(entity => ({
            name: entity.name,
            entityType: entity.entityType,
            definition: entity.definition || "",
            definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
            observationIds: entity.observationIds || []
        }));
        
        return {
            entities: cleanedEntities,
            relations: cleanRelations,
            observations: relevantObservations,
            stats: {
                totalMatched: relevantEntities.length,
                searchMode: 'traditional'
            }
        };
    }
}
```

### 5. 主集成逻辑（修改 searchNode）

```javascript
// src/tfidf/searchIntegrator.js

import { HybridSearchService } from './hybridSearchService.js';
import { TraditionalSearcher } from './traditionalSearch.js';

/**
 * 搜索集成器
 * 根据参数选择搜索模式
 */
export class SearchIntegrator {
    constructor(knowledgeGraphManager) {
        this.manager = knowledgeGraphManager;
        this.hybridService = new HybridSearchService({
            tfidfWeight: 0.7,   // 主要排序依据
            fuzzyWeight: 0.3,    // 辅助模糊匹配
            limit: 10,
            minScore: 0.01,
            fuzzyThreshold: 0.4
        });
        this.traditionalSearcher = new TraditionalSearcher();
        
        this.isIndexed = false;
    }
    
    /**
     * 确保索引已构建
     */
    async ensureIndex() {
        if (this.isIndexed) return;
        
        const graph = await this.manager.loadGraph();
        await this.hybridService.buildIndex(graph.entities, graph.observations);
        this.isIndexed = true;
    }
    
    /**
     * 主搜索方法
     */
    async searchNode(query, options = {}) {
        const {
            basicFetch = false,  // 默认使用混合搜索
            time = false,
            limit = 10,
            includeObservations = true,
            // 混合搜索专用参数
            tfidfWeight = 0.7,
            fuzzyWeight = 0.3,
            fuzzyThreshold = 0.4,
            minScore = 0.01
        } = options;
        
        const graph = await this.manager.loadGraph();
        
        // 模式选择
        if (basicFetch) {
            // 传统搜索模式
            const result = this.traditionalSearcher.search(query, graph, {
                time,
                includeObservations,
                maxRelations: 20
            });
            
            return {
                ...result,
                searchMode: 'traditional',
                _meta: {
                    basicFetch,
                    timestamp: new Date().toISOString()
                }
            };
        }
        
        // 混合搜索模式
        await this.ensureIndex();
        
        const result = this.hybridService.search(query, {
            limit,
            minScore,
            tfidfWeight,
            fuzzyWeight,
            fuzzyThreshold
        });
        
        // 转换为标准返回格式
        const entityNames = result.results.map(r => r.entityName);
        
        // 获取完整实体信息
        const matchedEntities = graph.entities.filter(e => 
            entityNames.includes(e.name)
        );
        
        // 获取匹配的观察
        let matchedObservations = [];
        if (includeObservations) {
            const obsContentMap = new Map();
            graph.observations.forEach(obs => {
                obsContentMap.set(obs.id, obs.content);
            });
            
            const relevantObsIds = new Set();
            matchedEntities.forEach(entity => {
                (entity.observationIds || []).forEach(id => {
                    relevantObsIds.add(id);
                });
            });
            
            matchedObservations = Array.from(relevantObsIds)
                .map(id => {
                    const obs = graph.observations.find(o => o.id === id);
                    return obs ? {
                        id: obs.id,
                        content: obs.content,
                        createdAt: time ? (obs.createdAt || null) : null
                    } : null;
                })
                .filter(o => o !== null);
        }
        
        // 获取相关关系
        const relevantRelationTypes = ['related_to', 'knows', 'connected_to', 'part_of', 'type_of'];
        const cleanRelations = graph.relations
            .filter(r => 
                entityNames.includes(r.from) && 
                entityNames.includes(r.to)
            )
            .slice(0, 20)
            .map(r => ({
                from: r.from,
                to: r.to,
                relationType: r.relationType
            }));
        
        // 按相关性排序返回实体
        const sortedEntities = result.results
            .map(r => matchedEntities.find(e => e.name === r.entityName))
            .filter(Boolean)
            .map(entity => ({
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition || "",
                definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
                observationIds: entity.observationIds || [],
                _relevanceScore: result.results.find(r => r.entityName === entity.name)?.relevanceScore || 0
            }));
        
        return {
            entities: sortedEntities,
            relations: cleanRelations,
            observations: matchedObservations,
            searchMode: 'hybrid',
            _meta: {
                basicFetch: false,
                totalCandidates: result.stats.totalCandidates,
                returnedCount: result.results.length,
                tfidfWeight,
                fuzzyWeight,
                timestamp: new Date().toISOString(),
                // 调试信息（可选）
                debug: result.debug
            }
        };
    }
    
    /**
     * 重建索引
     */
    async rebuildIndex() {
        this.isIndexed = false;
        await this.ensureIndex();
    }
    
    /**
     * 获取搜索服务状态
     */
    getStatus() {
        return {
            hybridStatus: this.hybridService.getStatus(),
            isIndexed: this.isIndexed
        };
    }
}
```

---

## MCP 工具注册修改

```javascript
// 修改 searchNode 工具注册

server.registerTool("searchNode", {
    title: "Search Node",
    description: "Search entities by query. Matches name, type, definition and observations. Supports traditional keyword matching and hybrid TF-IDF + Fuse.js search.",
    inputSchema: {
        query: z.string().describe("The search query to match against entity names, types, definitions, and observation content"),
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)"),
        basicFetch: z.boolean().optional().default(false).describe("Use traditional keyword matching instead of TF-IDF + Fuse.js hybrid search"),
        limit: z.number().optional().default(10).describe("Maximum number of entities to return"),
        tfidfWeight: z.number().optional().default(0.7).describe("Weight for TF-IDF ranking (0-1)"),
        fuzzyWeight: z.number().optional().default(0.3).describe("Weight for Fuse.js fuzzy matching (0-1)"),
        minScore: z.number().optional().default(0.01).describe("Minimum relevance score threshold")
    },
    outputSchema: {
        entities: z.array(SearchNodeEntitySchema),
        relations: z.array(RelationSchema),
        observations: z.array(z.object({
            id: z.number(),
            content: z.string(),
            createdAt: z.string().nullable()
        })),
        searchMode: z.enum(['traditional', 'hybrid']),
        _meta: z.object({
            basicFetch: z.boolean(),
            totalCandidates: z.number(),
            returnedCount: z.number(),
            timestamp: z.string()
        })
    }
}, async ({ query, time, basicFetch, limit, tfidfWeight, fuzzyWeight, minScore }) => {
    const result = await searchIntegrator.searchNode(query, {
        basicFetch,
        time,
        limit,
        tfidfWeight,
        fuzzyWeight,
        minScore
    });
    
    return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: {
            entities: result.entities,
            relations: result.relations,
            observations: result.observations,
            searchMode: result.searchMode,
            _meta: result._meta
        }
    };
});
```

---

## 实施计划

### Phase 1：创建模块结构

```
src/tfidf/
├── index.js                 # 主入口
├── naturalSearch.js         # TF-IDF搜索器
├── fuseSearch.js           # Fuse.js搜索器
├── hybridSearchService.js   # 混合搜索服务
├── traditionalSearch.js     # 传统搜索（保持）
└── searchIntegrator.js      # 搜索集成器
```

### Phase 2：实现核心模块

| 任务 | 描述 | 预估时间 |
|------|------|----------|
| 2.1 | naturalSearch.js | 1.5小时 |
| 2.2 | fuseSearch.js | 1小时 |
| 2.3 | hybridSearchService.js | 2小时 |
| 2.4 | traditionalSearch.js | 30分钟 |
| 2.5 | searchIntegrator.js | 1小时 |

### Phase 3：集成到主应用

| 任务 | 描述 | 预估时间 |
|------|------|----------|
| 3.1 | 修改 index.js 导入模块 | 15分钟 |
| 3.2 | 创建 SearchIntegrator 实例 | 15分钟 |
| 3.3 | 修改 searchNode 工具注册 | 30分钟 |
| 3.4 | 添加 npm install natural | 5分钟 |

### Phase 4：测试

| 任务 | 描述 | 预估时间 |
|------|------|----------|
| 4.1 | basicFetch=true 测试 | 30分钟 |
| 4.2 | basicFetch=false 测试 | 30分钟 |
| 4.3 | 权重调整测试 | 1小时 |
| 4.4 | 性能测试 | 1小时 |

**预估总工时：~10小时**

---

## 总结

### 核心特性

| 特性 | 实现 | 权重 |
|------|------|------|
| TF-IDF排序 | natural库 | **0.7** (主要) |
| 模糊匹配 | Fuse.js | **0.3** (辅助) |
| 传统回退 | basicFetch=true | - |
| 数据量控制 | limit参数 | 默认10 |

### 返回结构

```javascript
{
    entities: [...],
    relations: [...],
    observations: [...],
    searchMode: 'hybrid',  // 或 'traditional'
    _meta: {
        basicFetch: false,
        totalCandidates: 156,  // 总候选数
        returnedCount: 10,      // 返回数（受limit控制）
        tfidfWeight: 0.7,
        fuzzyWeight: 0.3,
        timestamp: "2026-02-09T..."
    }
}
```

### 下一步

1. 确认方案细节
2. 开始代码实现
3. 单元测试
4. 集成测试
