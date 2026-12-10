/**
 * Search Integrator
 * Main integration point for all search modules
 */

import { HybridSearchService } from './hybridSearchService.js';
import { TraditionalSearcher } from './traditionalSearch.js';
import { SqliteIndex, fingerprintOf, INDEX_SCHEMA_VERSION } from './sqliteIndex.js';
import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';
import os from 'os';
import { promises as fsp, statSync } from 'fs';

function formatIndexSize(sizeBytes) {
    if (sizeBytes >= 1024 * 1024) {
        return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    if (sizeBytes >= 1024) {
        return `${(sizeBytes / 1024).toFixed(2)} KB`;
    }
    return `${sizeBytes} B`;
}
// Coalesced index rebuild: wait for the write burst to go quiet before paying
// for a full BM25 rebuild, so N writes in one tool call cost one rebuild
// instead of N. Trailing debounce; the cap keeps a writer that never pauses
// from starving the rebuild forever.
const INDEX_REBUILD_IDLE_MS = 500;
const INDEX_REBUILD_MAX_DELAY_MS = 5000;

/**
 * Format timestamp object to string for API response
 * Input: {utc: "ISO8601", timezone: "IANA"} or string or null
 * Output: "YYYY-MM-DD HH:mm:ss Timezone" or null
 */
function formatTimestampForApi(ts) {
    if (!ts) return null;
    if (typeof ts === 'string') return ts;
    if (typeof ts === 'object' && ts.utc && ts.timezone) {
        // Use Intl.DateTimeFormat to properly convert UTC to local timezone
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: ts.timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
        const parts = formatter.formatToParts(new Date(ts.utc));
        const getPart = (type) => parts.find(p => p.type === type).value;
        const y = getPart('year');
        const mo = getPart('month');
        const d = getPart('day');
        const h = getPart('hour');
        const mi = getPart('minute');
        const s = getPart('second');
        return `${y}-${mo}-${d} ${h}:${mi}:${s} ${ts.timezone}`;
    }
    return null;
}

/**
 * Search Integrator
 * Routes search requests to appropriate search mode
 */
export class SearchIntegrator {
    constructor(knowledgeGraphManager) {
        this.manager = knowledgeGraphManager;
        this.hybridService = new HybridSearchService({
            bm25Weight: 0.7,
            limit: 15,
            minScore: 0.1
        });
        this.traditionalSearcher = new TraditionalSearcher();

        this.isIndexed = false;

        // Index rebuild scheduling. Any mutation bumps _indexGeneration, so a
        // build that started before that mutation cannot report the index ready.
        this._indexGeneration = 0;
        // In-flight build, shared by every concurrent ensureIndex() caller
        this._buildPromise = null;
        // Trailing debounce timer + anti-starvation cap timer
        this._rebuildTimer = null;
        this._rebuildMaxTimer = null;
        this._rebuildScheduled = false;
        this._rebuildRunning = false;

        // Persistent index. Created on first use; null until a memory directory
        // is known, and permanently null if the database cannot be opened.
        this.sqlite = null;
        this.sqliteDisabled = false;
        this._sqliteSize = null;
        // Entities touched since the last build. A write names the entity it
        // changed, so the next build only re-indexes those.
        this._dirty = new Set();
    }

    /**
     * Ensure index is built
     * @param {string} label - Label for log message (default: 'Index built')
     */
    async ensureIndex(label = 'Index built') {
        if (this.isIndexed) return;

        // Several callers can pass the guard above before any of them finishes
        // building, so share one in-flight build instead of running them all.
        if (this._buildPromise) return this._buildPromise;

        const generation = this._indexGeneration;
        const startTime = Date.now();

        this._buildPromise = (async () => {
            const graph = await this.manager.loadGraph();
            const mode = await this._buildInto(graph);

            // A write that landed while we were building bumped the generation:
            // this index is already stale, so do not report it as ready.
            this.isIndexed = generation === this._indexGeneration;

            const elapsed = Date.now() - startTime;
            const indexSizeStr = formatIndexSize(this.getIndexSize());
            console.error(`[MCP Server] ${label}: ${indexSizeStr} in ${elapsed}ms (${mode}) at ${new Date().toISOString()}`);

            if (!this.isIndexed) {
                // Keep the index fresh without blocking the caller
                this._scheduleRebuild();
            }
        })();

        try {
            await this._buildPromise;
        } finally {
            this._buildPromise = null;
        }
    }

    /**
     * Record that a write touched this entity, so the next build can be incremental.
     * @param {string} entityName
     */
    /**
     * Mark several entities as needing re-indexing - one save can touch many,
     * and the caller only knows the names, not the documents behind them.
     * @param {string[]} names
     */
    markEntitiesDirty(names) {
        if (!names || names.length === 0) return;
        for (const name of names) this._dirty.add(name);
        this.rebuildIndex();
    }

    markEntityDirty(entityName) {
        if (!entityName) return;
        this._dirty.add(entityName);
        this.rebuildIndex();
    }

    /**
     * Apply the pending entity changes to the existing index.
     * Each dirty entity has its documents dropped and re-indexed; everything
     * else in the database is left alone.
     * @param {object} graph
     * @param {string} fingerprint
     */
    _buildIncremental(graph, fingerprint) {
        const sqlite = this.sqlite;
        const searcher = this.hybridService.tfidfSearcher;
        const obsContentMap = new Map();
        for (const obs of graph.observations) obsContentMap.set(obs.id, obs.content);

        const names = Array.from(this._dirty);
        this._dirty.clear();
        for (const name of names) {
            sqlite.removeEntity(name);
            const entity = graph.entities.find(e => e.name === name);
            if (entity) searcher.indexEntityToSql(sqlite, entity, obsContentMap);
        }
        sqlite.refreshStats(fingerprint);
        searcher.attachSql(sqlite);
        this.hybridService.isIndexed = true;
        this._sqliteSize = null;
    }

    /**
     * Build the index, preferring the SQLite copy when a memory directory is known.
     *
     * The database is a cache over memory.jsonl: whenever the fingerprint of the
     * JSONL does not match the one recorded in the index, it is rebuilt from
     * scratch. A database that cannot be opened must not take search down with
     * it, so every failure here falls back to the in-memory index.
     *
     * @param {object} graph
     * @returns {Promise<string>} which backend served this build
     */
    async _buildInto(graph) {
        const searcher = this.hybridService.tfidfSearcher;
        const memoryFilePath = this.manager && this.manager.memoryFilePath;
        const memoryDir = memoryFilePath ? path.dirname(memoryFilePath) : null;

        if (!memoryDir || this.sqliteDisabled) {
            await this.hybridService.buildIndex(graph.entities, graph.observations);
            return 'heap';
        }

        try {
            const fingerprint = fingerprintOf(JSON.stringify(graph));

            if (!this.sqlite) {
                this.sqlite = new SqliteIndex(path.join(memoryDir, '.memfs-index.sqlite')).open();
            }

            // A non-empty dirty set means a write told us which entities changed. Never
        // let a fingerprint that says "unchanged" override that: it clears the dirty
        // set on the way out, and the update it skipped is then unrecoverable.
        if (this._dirty.size === 0 && this.sqlite.isFresh(fingerprint)) {
                searcher.attachSql(this.sqlite);
                this._dirty.clear();
                this.hybridService.isIndexed = true;
                return 'sqlite, reused';
            }

            // A write that named its entity can be applied to the existing index
            // instead of re-tokenizing the whole corpus.
            if (this._dirty.size > 0 && this.sqlite.getStats().totalDocs > 0 &&
                this.sqlite.getSchemaVersion() === INDEX_SCHEMA_VERSION) {
                const touched = this._dirty.size;
                this._buildIncremental(graph, fingerprint);
                return 'sqlite, incremental (' + touched + ' entities)';
            }

            searcher.buildIndexToSql(this.sqlite, graph.entities, graph.observations, fingerprint);
            searcher.attachSql(this.sqlite);
            this.hybridService.isIndexed = true;
            return 'sqlite, built';
        } catch (error) {
            console.error('[MCP Server] SQLite index unavailable (' + error.message +
                '); falling back to the heap index');
            // Do not latch this off: the next build retries the database.
            this.sqlite = null;
            await this.hybridService.buildIndex(graph.entities, graph.observations);
            return 'heap (fallback)';
        }
    }

    /**
     * Get index size in bytes
     */
    getIndexSize() {
        // The footprint of the database is a fact about a file on disk, not about
        // whether this build won the generation race. A build that ran while a
        // write landed leaves isIndexed false by design, and gating on it here
        // reported 0 B for a 61 MB file -- the one number this log line exists to
        // carry. The heap path has no file behind it, so the guard belongs there.
        if (this.sqlite) {
            if (this._sqliteSize === null) this._sqliteSize = this._statSize(this.sqlite.dbPath);
            if (this._sqliteSize !== null) return this._sqliteSize;
        }
        if (!this.isIndexed) return 0;
        const stats = this.hybridService.tfidfSearcher.getStats();
        return stats.indexSizeBytes || 0;
    }

    _statSize(file) {
        try {
            return statSync(file).size;
        } catch {
            return null;
        }
    }

    /**
     * Main search method
     */
    async searchNode(query, options = {}) {
        const {
            legacyGrep = false,  // Default: hybrid search
            time = false,
            limit = 15,          // Default: 15 results
            maxObservationsPerEntity = 5,  // Default: 5 per entity
            includeObservations = true,
            // Hybrid search parameters
            bm25Weight = 0.7,
            minScore = 0.1
        } = options;

        const graph = await this.manager.loadGraph();

        // Mode selection
        if (legacyGrep) {
            // Traditional search mode
            const result = this.traditionalSearcher.search(query, graph, {
                time,
                includeObservations,
                maxRelations: 20,
                limit,
                maxObservationsPerEntity
            });

            // 保留 TraditionalSearcher 返回的 _meta，仅更新 timestamp
            return {
                searchMode: 'traditional',
                _meta: {
                    ...result._meta,
                    timestamp: new Date().toISOString()
                },
                ...result
            };
        }

        // Hybrid search mode
        await this.ensureIndex();

        const result = this.hybridService.search(query, {
            limit,
            minScore,
            bm25Weight
        });

        // Convert to standard return format - 只返回排序后的实体名列表
        const entityNames = result.results.map(r => r.entityName);

        // Get full entity info - 严格基于 entityNames，不额外过滤
        const matchedEntities = entityNames
            .map(name => graph.entities.find(e => e.name === name))
            .filter(Boolean);

        // Get related relations
        // Limit relations to 2x limit to keep output manageable
        const cleanRelations = graph.relations
            .filter(r =>
                entityNames.includes(r.from) &&
                entityNames.includes(r.to)
            )
            .slice(0, limit * 2)
            .map(r => ({
                from: r.from,
                to: r.to,
                relationType: r.relationType
            }));

        // Step 5: Collect related entities through relations (关联实体推荐)
        // Entities connected to matched entities participate in ranking

        const directEntityNames = new Set(entityNames);  // Directly matched entities

        // Use gram tokens from hybridService.search() for relation matching
        // These are the processed tokens including fullQuery, bigrams, trigrams, etc.
        const queryTerms = result.terms || [];

        // Base score for related entities
        const BASE_RELATED_SCORE = 0.5;
        // Boost score when relation type matches query
        const RELATION_MATCH_BOOST = 1.5;

        // Collect ALL entities connected through relations (regardless of query match)
        const relationConnectedEntities = new Map();

        graph.relations.forEach(r => {
            // Check if relation type matches any gram token
            const relationTypeLower = r.relationType.toLowerCase();
            const relationMatchesQuery = queryTerms.some(term => 
                relationTypeLower.includes(term.toLowerCase())
            );
            const scoreBoost = relationMatchesQuery ? RELATION_MATCH_BOOST : BASE_RELATED_SCORE;

            // If 'from' is directly matched and 'to' is NOT directly matched, add 'to' as related
            if (directEntityNames.has(r.from) && !directEntityNames.has(r.to)) {
                const existing = relationConnectedEntities.get(r.to) || {
                    entityName: r.to,
                    relatedScore: 0,
                    relationMatchCount: 0,
                    relatedThrough: []
                };

                existing.relatedScore = Math.max(existing.relatedScore, scoreBoost);
                existing.relatedThrough.push({
                    from: r.from,
                    relationType: r.relationType,
                    matched: relationMatchesQuery
                });

                relationConnectedEntities.set(r.to, existing);
            }

            // If 'to' is directly matched and 'from' is NOT directly matched, add 'from' as related
            if (directEntityNames.has(r.to) && !directEntityNames.has(r.from)) {
                const existing = relationConnectedEntities.get(r.from) || {
                    entityName: r.from,
                    relatedScore: 0,
                    relationMatchCount: 0,
                    relatedThrough: []
                };

                existing.relatedScore = Math.max(existing.relatedScore, scoreBoost);
                existing.relatedThrough.push({
                    to: r.to,
                    relationType: r.relationType,
                    matched: relationMatchesQuery
                });

                relationConnectedEntities.set(r.from, existing);
            }
        });

        // Merge relation-connected entities into final results
        const finalRelatedEntities = Array.from(relationConnectedEntities.values())
            .sort((a, b) => b.relatedScore - a.relatedScore);

        // Return entities in relevance order (LLM注意力头自动处理)
        // Related entities are appended after directly matched entities
        const sortedDirectEntities = entityNames
            .map(name => matchedEntities.find(e => e.name === name))
            .filter(Boolean)
            .map(entity => ({
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition || "",
                definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
                observationIds: entity.observationIds || []
            }));

        // Get full entity info for related entities
        // IMPORTANT: Look up from graph.entities, NOT matchedEntities
        // Because related entities are NOT in matchedEntities
        const sortedRelatedEntities = finalRelatedEntities
            .map(related => {
                const entity = graph.entities.find(e => e.name === related.entityName);
                return entity ? {
                    name: entity.name,
                    entityType: entity.entityType,
                    definition: entity.definition || "",
                    definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
                    observationIds: entity.observationIds || [],
                    _related: {
                        relatedThrough: related.relatedThrough
                    }
                } : null;
            })
            .filter(Boolean);

        // Combine: directly matched entities first, then related entities
        // 限制总实体数为 limit，避免关联实体无限追加
        const sortedEntities = [...sortedDirectEntities, ...sortedRelatedEntities].slice(0, limit);

        // Get matched observations (from both direct and related entities)
        let matchedObservations = [];
        if (includeObservations) {
            const obsContentMap = new Map();
            graph.observations.forEach(obs => {
                obsContentMap.set(obs.id, obs.content);
            });

            // Tokenize query for observation scoring
            const queryTerms = query.toLowerCase().split(/\s+/).filter(k => k.length >= 2);

            // Create entity name to score map from hybrid search results
            const entityScoreMap = new Map();
            result.results.forEach(r => {
                entityScoreMap.set(r.entityName, r.finalScore || 0);
            });

            // Score and collect observations by relevance
            const scoredObservations = [];
            
            // All entities to collect observations from (direct + related)
            const allEntitiesForObs = [...matchedEntities];
            
            // Add related entities with their scores
            sortedRelatedEntities.forEach(entity => {
                if (!entityScoreMap.has(entity.name)) {
                    entityScoreMap.set(entity.name, 0.5);
                }
                allEntitiesForObs.push(entity);
            });
            
            allEntitiesForObs.forEach(entity => {
                const entityScore = entityScoreMap.get(entity.name) || 0;
                // CRITICAL: 先在实体的「全部」观察里做匹配，再按分数截断。
                // 原实现 slice(0, N) 取的是插入顺序的头部 N 条，新增观察排在尾部 → 结构性不可达。
                const entityObs = entity.observationIds || [];
                entityObs.forEach(id => {
                    const obs = graph.observations.find(o => o.id === id);
                    const content = obsContentMap.get(id);
                    if (obs && content) {
                        // Calculate relevance: matching terms ratio * entity score (aggregate score)
                        const matchedTerms = queryTerms.filter(term => 
                            content.toLowerCase().includes(term)
                        ).length;
                        const termRatio = queryTerms.length > 0 ? matchedTerms / queryTerms.length : 0;

                        // DELIBERATE: 零命中的观察同样返回 —— 检索只负责召回，相关性判断交给模型。
                        // 不要在此处按 termRatio 过滤：仅靠名称/定义命中的实体（如「米哈游运营问题」）
                        // 的观察与查询无字面交集，一旦过滤就会丢掉全部内容上下文。
                        // 数量由 per-entity cap + totalObsLimit 兜底，不靠相关性过滤。
                        
                        // Aggregate score = term matching ratio × entity relevance
                        const aggregateScore = termRatio * entityScore;
                        
                        scoredObservations.push({
                            id,
                            entityName: entity.name,
                            obs,
                            aggregateScore,
                            termRatio
                        });
                    }
                });
            });

            // Sort by aggregate score (entity relevance × term matching)
            scoredObservations.sort((a, b) => {
                if (b.aggregateScore !== a.aggregateScore) return b.aggregateScore - a.aggregateScore;
                // Secondary: more matching terms first
                return b.termRatio - a.termRatio;
            });

            // Per-entity cap: 每个实体最多 maxObservationsPerEntity 条（取已排序候选中该实体的前 N 条）
            const perEntityCount = new Map();
            const cappedObservations = [];
            for (const item of scoredObservations) {
                const used = perEntityCount.get(item.entityName) || 0;
                if (used >= maxObservationsPerEntity) continue;
                perEntityCount.set(item.entityName, used + 1);
                cappedObservations.push(item);
            }

            // Total observations limit = limit × maxObservationsPerEntity
            const totalObsLimit = limit * maxObservationsPerEntity;

            // Take top totalObsLimit observations
            matchedObservations = cappedObservations
                .slice(0, totalObsLimit)
                .map(item => {
                    if (!time) return { id: item.id, content: item.obs.content };
                    const createdAt = formatTimestampForApi(item.obs.createdAt) ?? null;
                    const updatedAt = formatTimestampForApi(item.obs.updatedAt) ?? null;
                    const result = { id: item.id, content: item.obs.content, createdAt };
                    if (updatedAt !== null) result.updatedAt = updatedAt;
                    return result;
                });
        }

        return {
            entities: sortedEntities,
            relations: cleanRelations,
            observations: matchedObservations,
            _meta: {
                query,
                fullQuery: result.fullQuery,
                terms: result.terms,
                totalCandidates: result.stats.totalCandidates + (result.stats.totalCandidates - directEntityNames.size),
                returnedCount: result.stats.returnedCount,
                relatedEntitiesCount: sortedRelatedEntities.length,
                bm25Weight,
                minScore: result.stats.minScore,
                limit,
                indexStatus: this.isIndexed ? 'ready' : 'rebuilding',
                rebuildScheduled: this._rebuildScheduled || false,
                timestamp: new Date().toISOString(),
                tokenization: result.debug?.tokenization || []
            }
        };
    }

    /**
     * Mark the index stale and schedule a coalesced rebuild. Never blocks.
     *
     * Every mutation advances the generation, so a rebuild that started before
     * a write must not mark the index ready when it finishes. Repeated calls
     * inside the idle window collapse into a single rebuild.
     */
    rebuildIndex() {
        // Mark as needing rebuild
        this.isIndexed = false;
        this.hybridService.isIndexed = false;

        // Any write invalidates the result of a build already in flight
        this._indexGeneration++;

        // Don't await - rebuild in background
        this._scheduleRebuild();
    }

    /**
     * Schedule a coalesced background rebuild (trailing debounce).
     * Every new write pushes the rebuild out, so a burst of N writes pays for
     * one rebuild instead of N, while the cap timer keeps a writer that never
     * pauses from starving it forever.
     */
    _scheduleRebuild() {
        this._rebuildScheduled = true;

        if (this._rebuildTimer) clearTimeout(this._rebuildTimer);
        this._rebuildTimer = setTimeout(() => this._runRebuild(), INDEX_REBUILD_IDLE_MS);

        if (!this._rebuildMaxTimer) {
            this._rebuildMaxTimer = setTimeout(() => this._runRebuild(), INDEX_REBUILD_MAX_DELAY_MS);
        }
    }

    /**
     * Run the scheduled rebuild; ensureIndex() re-arms us if it went stale
     */
    async _runRebuild() {
        if (this._rebuildRunning) return;
        this._rebuildRunning = true;
        this._clearRebuildTimers();

        try {
            // ensureIndex logs 'Index rebuilt' when label is passed
            // If already indexed (e.g. by a concurrent searchNode call), returns silently
            await this.ensureIndex('Index rebuilt');
        } catch (e) {
            console.error('[MCP Server] Index rebuild failed:', e.message);
        } finally {
            this._rebuildRunning = false;
        }
    }

    /**
     * Drop any pending rebuild timers
     */
    _clearRebuildTimers() {
        if (this._rebuildTimer) {
            clearTimeout(this._rebuildTimer);
            this._rebuildTimer = null;
        }
        if (this._rebuildMaxTimer) {
            clearTimeout(this._rebuildMaxTimer);
            this._rebuildMaxTimer = null;
        }
        this._rebuildScheduled = false;
    }

    /**
     * Get search service status
     */
    getStatus() {
        return {
            hybridStatus: this.hybridService.getStatus(),
            isIndexed: this.isIndexed
        };
    }

    /**
     * Analyze duplicates across observations, entities, and relations
     * Uses BM25 mean similarity + inverted index pre-filtering
     */
    async analyzeDuplicates({ threshold = 0.8, scope = 'all', maxPairs = 50 } = {}) {
        const startTime = Date.now();
        const graph = await this.manager.loadGraph();
        await this.ensureIndex();

        const bm25 = this.hybridService.tfidfSearcher;
        const result = {
            observationPairs: [],
            entityPairs: [],
            relationDuplicates: [],
            stats: { duration: 0, candidatesChecked: 0, pairsFound: 0 }
        };

        const obsScope = scope === 'all' || scope === 'observation';
        const entityScope = scope === 'all' || scope === 'entity';

        if (obsScope) {
            const obsDocIds = [];
            bm25.documents.forEach((doc, docId) => {
                if (docId.startsWith('obs:')) obsDocIds.push(docId);
            });
            result._obsDocIds = obsDocIds;
            result._obsMap = Array.from(graph.observations.map(o => ['obs:' + o.id, o.content]));
        }
        if (entityScope) {
            const entityNames = [];
            bm25.documents.forEach((doc, docId) => {
                if (docId.startsWith('entity:') && !entityNames.includes(doc.entityName)) {
                    entityNames.push(doc.entityName);
                }
            });
            result._entityNames = entityNames;
        }

        const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dedupWorker.js');
        const allWorkers = [];

        // --- Concurrent dispatch: observation + entity workers ---
        if (obsScope && result._obsDocIds.length >= 50) {
            const numWorkers = Math.min(os.cpus().length || 4, 8);
                const chunkSize = Math.ceil(result._obsDocIds.length / numWorkers);
            const chunks = [];
            for (let i = 0; i < result._obsDocIds.length; i += chunkSize) {
                chunks.push(result._obsDocIds.slice(i, i + chunkSize));
            }
            for (const chunk of chunks) {
                allWorkers.push(new Promise((resolve, reject) => {
                    const w = new Worker(workerPath, {
                        workerData: {
                            mode: 'obs',
                            memoryFilePath: this.manager.memoryFilePath,
                            chunk, threshold, maxPairs,
                            obsMap: result._obsMap
                        }
                    });
                    w.on('message', resolve);
                    w.on('error', reject);
                    w.on('exit', c => { if (c !== 0) reject(new Error(`Worker exit ${c}`)); });
                }));
            }
        }

        if (entityScope && result._entityNames.length >= 20) {
            const numWorkers = Math.min(os.cpus().length || 4, 8);
            const names = result._entityNames;
            const chunkSize = Math.ceil(names.length / numWorkers);
            for (let i = 0; i < names.length; i += chunkSize) {
                const start = i;
                const end = Math.min(i + chunkSize, names.length);
                allWorkers.push(new Promise((resolve, reject) => {
                    const w = new Worker(workerPath, {
                        workerData: {
                            mode: 'entity',
                            memoryFilePath: this.manager.memoryFilePath,
                            entityNames: names, start, end,
                            threshold, maxPairs
                        }
                    });
                    w.on('message', resolve);
                    w.on('error', reject);
                    w.on('exit', c => { if (c !== 0) reject(new Error(`Worker exit ${c}`)); });
                }));
            }
        }

        // --- Run all workers concurrently ---
        const workerResults = await Promise.all(allWorkers);

        // --- Process results ---
        const allRawScores = [];
        for (const wr of workerResults) {
            if (wr.error) { console.error('[Dedup] Worker error:', wr.error); continue; }
            if (wr.checked !== undefined) {
                result.stats.candidatesChecked += wr.checked;
            }
            if (wr.rawScores) allRawScores.push(...wr.rawScores);
            if (wr.pairs) {
                result.stats.pairsFound += wr.pairs.length;
                if (wr.pairs.length > 0 && 'observationA' in wr.pairs[0]) {
                    result.observationPairs.push(...wr.pairs);
                } else {
                    result.entityPairs.push(...wr.pairs);
                }
            }
        }

        // --- Small datasets: inline fallback (runs after workers but small, negligible) ---
        if (obsScope && result._obsDocIds.length < 50) {
            const seen = new Set();
            const pairs = [];
            const obsMap = new Map(result._obsMap);
            for (const docIdA of result._obsDocIds) {
                const docA = bm25.documents.get(docIdA);
                if (!docA) continue;
                const sc = new Map();
                for (const token of docA.tokens) {
                    const df = bm25.docFrequency.get(token) || 0;
                    if (df > 200) continue;
                    const dm = bm25.invertedIndex.get(token);
                    if (dm) dm.forEach((_, did) => {
                        if (did !== docIdA && did.startsWith('obs:')) sc.set(did, (sc.get(did) || 0) + 1);
                    });
                }
                const cands = Array.from(sc.entries()).filter(([, c]) => c >= 2)
                    .sort((a, b) => b[1] - a[1]).slice(0, 100);
                for (const [docIdB] of cands) {
                    const pk = docIdA < docIdB ? `${docIdA}|${docIdB}` : `${docIdB}|${docIdA}`;
                    if (seen.has(pk)) continue;
                    seen.add(pk);
                    const score = bm25.computeDocSimilarity(docIdA, docIdB);
                    if (score >= threshold) pairs.push({ docIdA, docIdB, score });
                }
            }
            pairs.sort((a, b) => b.score - a.score);
            allRawScores.push(...pairs.map(p => p.score));
            result.observationPairs = pairs.slice(0, maxPairs).map(p => ({
                observationA: { id: parseInt(p.docIdA.replace('obs:', ''), 10), content: obsMap.get(p.docIdA) || '' },
                observationB: { id: parseInt(p.docIdB.replace('obs:', ''), 10), content: obsMap.get(p.docIdB) || '' },
                similarityScore: parseFloat(p.score.toFixed(4))
            }));
            result.stats.candidatesChecked += seen.size;
            result.stats.pairsFound += pairs.length;
        }

        if (entityScope && result._entityNames.length < 20) {
            const names = result._entityNames;
            const seen = new Set();
            const pairs = [];
            for (let i = 0; i < names.length; i++) {
                for (let j = i + 1; j < names.length; j++) {
                    const nameA = names[i], nameB = names[j];
                    let bestScore = 0, bestPair = { docIdA: null, docIdB: null };
                    for (const [dA] of bm25.documents) {
                        if (!dA.startsWith('entity:') || !dA.includes(nameA)) continue;
                        for (const [dB] of bm25.documents) {
                            if (!dB.startsWith('entity:') || !dB.includes(nameB)) continue;
                            const pk = dA < dB ? `${dA}|${dB}` : `${dB}|${dA}`;
                            if (seen.has(pk)) continue;
                            seen.add(pk);
                            const score = bm25.computeDocSimilarity(dA, dB);
                            if (score > bestScore) { bestScore = score; bestPair = { docIdA: dA, docIdB: dB }; }
                        }
                    }
                    if (bestScore >= threshold) pairs.push({ entityNameA: nameA, entityNameB: nameB, score: bestScore, ...bestPair });
                }
            }
            pairs.sort((a, b) => b.score - a.score);
            allRawScores.push(...pairs.map(p => p.score));
            result.entityPairs = pairs.slice(0, maxPairs).map(p => ({
                entityA: { name: p.entityNameA, matchedField: 'name', matchedContent: '' },
                entityB: { name: p.entityNameB, matchedField: 'name', matchedContent: '' },
                similarityScore: parseFloat(p.score.toFixed(4))
            }));
            result.stats.candidatesChecked += seen.size;
            result.stats.pairsFound += pairs.length;
        }

        // Normalize similarity scores to 0-1 (same approach as searchNode)
        const maxScore = allRawScores.length > 0 ? Math.max(...allRawScores) : 1;
        for (const p of result.observationPairs) {
            p.normalizedScore = parseFloat((p.similarityScore / maxScore).toFixed(4));
            delete p.similarityScore;
        }
        for (const p of result.entityPairs) {
            p.normalizedScore = parseFloat((p.similarityScore / maxScore).toFixed(4));
            delete p.similarityScore;
        }

        // Build distribution histogram from all normalized scores (before maxPairs trim)
        const allNormScores = allRawScores.map(s => s / maxScore);
        const bins = 10;
        const normHist = new Array(bins).fill(0);
        for (const s of allNormScores) {
            if (s >= 0) normHist[Math.min(Math.floor(s * bins), bins - 1)]++;
        }
        result.distribution = {
            totalCandidatesChecked: result.stats.candidatesChecked,
            totalPairsAboveThreshold: allNormScores.length,
            totalReturned: result.observationPairs.length + result.entityPairs.length,
            normalizedRange: {
                min: allNormScores.length > 0 ? Math.min(...allNormScores) : 0,
                max: allNormScores.length > 0 ? Math.max(...allNormScores) : 0
            },
            histogram: normHist.map((count, i) => ({
                range: [(i / bins).toFixed(2), ((i + 1) / bins).toFixed(2)],
                count,
                pct: allNormScores.length > 0 ? parseFloat((count / allNormScores.length * 100).toFixed(1)) : 0
            })).filter(b => b.count > 0).reverse(),
            suggestedThreshold: 0.8
        };

        // Sort and trim final results
        result.observationPairs.sort((a, b) => b.normalizedScore - a.normalizedScore);
        result.observationPairs = result.observationPairs.slice(0, maxPairs);
        result.entityPairs.sort((a, b) => b.normalizedScore - a.normalizedScore);
        result.entityPairs = result.entityPairs.slice(0, maxPairs);

        // 3. Relation duplicates (exact (from, to) pair with multiple relationTypes)
        if (scope === 'all' || scope === 'relation') {
            const relationGroups = new Map();
            graph.relations.forEach(r => {
                const key = `${r.from}|${r.to}`;
                if (!relationGroups.has(key)) {
                    relationGroups.set(key, { from: r.from, to: r.to, relationTypes: [] });
                }
                relationGroups.get(key).relationTypes.push(r.relationType);
            });

            relationGroups.forEach(group => {
                const unique = [...new Set(group.relationTypes)];
                if (unique.length !== group.relationTypes.length) {
                    const typeCounts = new Map();
                    group.relationTypes.forEach(t => typeCounts.set(t, (typeCounts.get(t) || 0) + 1));
                    const duplicates = Array.from(typeCounts.entries())
                        .filter(([, count]) => count > 1)
                        .map(([type, count]) => ({ relationType: type, count }));
                    if (duplicates.length > 0) {
                        result.relationDuplicates.push({
                            from: group.from,
                            to: group.to,
                            duplicates
                        });
                    }
                }
            });
        }

        delete result._obsDocIds;
        delete result._obsMap;
        delete result._entityNames;
        result.stats.duration = Date.now() - startTime;
        return result;
    }
}
