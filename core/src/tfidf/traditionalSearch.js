/**
 * Traditional Search Module
 * Preserves existing keyword matching logic for backward compatibility
 */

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
 * Traditional Searcher
 * Maintains existing search behavior for legacyGrep=true
 */
export class TraditionalSearcher {
    constructor(options = {}) {
        this.options = {
            maxRelations: options.maxRelations || 20,
            maxEntities: options.maxEntities || 15,      // 默认限制实体数量
            maxObservations: options.maxObservations || 30, // 默认限制观察总数
            maxObservationsPerEntity: options.maxObservationsPerEntity || 5, // 每个实体最多返回的观察数
            ...options
        };
    }

    /**
     * Search using traditional keyword matching
     */
    search(query, graph, options = {}) {
        const {
            time = false,
            includeObservations = true,
            limit = 15  // 最大实体数量
        } = options;

        // 逐次调用的 options 优先于构造期默认值。
        // 此前只读 this.options，导致 searchNode 传入的 maxObservationsPerEntity 被静默忽略，
        // legacy 路径永远停在构造期的 5。
        const maxRelations = options.maxRelations ?? this.options.maxRelations;
        const maxObservationsPerEntity =
            options.maxObservationsPerEntity ?? this.options.maxObservationsPerEntity;

        // Parse keywords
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

            // Check observations - only set isRelevant if observations contain keywords
            const entityObs = (entity.observationIds || [])
                .map(id => ({ id, content: obsContentMap.get(id) }))
                .filter(o => o.content !== undefined);

            for (const obs of entityObs) {
                if (containsKeyword(obs.content)) {
                    if (!isRelevant) isRelevant = true;
                    relevantObsIds.push(obs.id);
                }
            }

            // Only add to relevantEntities if isRelevant is true (from name, type, def, or observations)
            if (isRelevant) {
                relevantEntities.push(entity);
                entityObservationMap.set(entity.name, relevantObsIds);
            }
        }

        // 注：此处原有一段 "relevantObservationIds / relevantObservations" 预扫描，
        // 结果从未被使用，属于纯粹的死代码 + 一次多余的全图扫描，已移除。
        // Filter relations
        const cleanRelations = graph.relations
            .filter(r =>
                relevantEntities.some(e => e.name === r.from) &&
                relevantEntities.some(e => e.name === r.to)
            )
            .slice(0, maxRelations)
            .map(r => ({
                from: r.from,
                to: r.to,
                relationType: r.relationType
            }));

        // Limit entities to 'limit' parameter (default 15)
        const limitedEntities = relevantEntities.slice(0, limit);

        // Collect observation IDs from limited entities only, score by term matching
        //
        // CRITICAL: 必须先在该实体的「全部」观察中做关键词匹配，再按分数截断。
        // 原实现是 observationIds.slice(0, maxObservationsPerEntity) —— 按插入顺序取头部 N 条再匹配，
        // 于是 addObservation 追加到尾部的新观察永远无法参与匹配，无论其相关性多高。
        // 这是「legacyGrep 看不见新观察」的真正根因，与索引/数据源无关。
        const scoredEntityObs = [];
        limitedEntities.forEach((entity, entityIndex) => {
            const entityObs = entity.observationIds || [];
            entityObs.forEach(id => {
                const content = obsContentMap.get(id);
                if (content && containsKeyword(content)) {
                    // Score: earlier entities in relevance list get higher score
                    // Aggregate score = (1 - entityIndex / total) × term matching ratio
                    const matchedTerms = keywords.filter(kw => 
                        content.toLowerCase().includes(kw.toLowerCase())
                    ).length;
                    const termRatio = keywords.length > 0 ? matchedTerms / keywords.length : 0;
                    const entityWeight = 1 - (entityIndex / (limitedEntities.length || 1));
                    const aggregateScore = termRatio * entityWeight;

                    scoredEntityObs.push({
                        id,
                        entityName: entity.name,
                        aggregateScore,
                        termRatio,
                        entityIndex
                    });
                }
            });
        });

        // Sort by aggregate score
        scoredEntityObs.sort((a, b) => {
            if (b.aggregateScore !== a.aggregateScore) return b.aggregateScore - a.aggregateScore;
            return b.termRatio - a.termRatio;
        });

        // Per-entity cap: 每个实体最多 maxObservationsPerEntity 条（在已排序的候选里取该实体的前 N 条）
        const perEntityCount = new Map();
        const cappedEntityObs = [];
        for (const item of scoredEntityObs) {
            const used = perEntityCount.get(item.entityName) || 0;
            if (used >= maxObservationsPerEntity) continue;
            perEntityCount.set(item.entityName, used + 1);
            cappedEntityObs.push(item);
        }

        // Total observations limit = limit × maxObservationsPerEntity
        const totalObsLimit = limit * maxObservationsPerEntity;

        // Take top totalObsLimit observations
        const limitedObsArray = cappedEntityObs
            .slice(0, totalObsLimit)
            .map(item => item.id);

        // Build observation content lookup for limited entities
        const limitedObsContentMap = new Map();
        limitedObsArray.forEach(id => {
            const obs = graph.observations.find(o => o.id === id);
            if (obs) {
                limitedObsContentMap.set(id, obs.content);
            }
        });

        // Clean observations - only those from limited entities
        const cleanedObservations = limitedObsArray
            .map(id => {
                const obs = graph.observations.find(o => o.id === id);
                return obs ? {
                    id: obs.id,
                    content: obs.content,
                    createdAt: time ? formatTimestampForApi(obs.createdAt) : null,
                    updatedAt: time ? formatTimestampForApi(obs.updatedAt) : null
                } : null;
            })
            .filter(o => o !== null);

        // Clean entities
        const cleanedEntities = limitedEntities.map(entity => ({
            name: entity.name,
            entityType: entity.entityType,
            definition: entity.definition || "",
            definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
            observationIds: entity.observationIds || []
        }));

        return {
            entities: cleanedEntities,
            relations: cleanRelations,
            observations: cleanedObservations,
            searchMode: 'traditional',
            _meta: {
                legacyGrep: true,
                totalCandidates: relevantEntities.length,
                returnedCount: cleanedEntities.length,
                bm25Weight: 0,
                fuzzyWeight: 0,
                timestamp: new Date().toISOString()
            }
        };
    }
}
