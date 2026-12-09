/**
 * BM25 Search Module
 * Pure JavaScript implementation for better Chinese/foreign language support
 * No dependency on external libraries
 * 
 * BM25 (Best Matching 25) is a ranking function used in information retrieval
 * Formula: score = Σ IDF(qi) × (f(qi,D) × (k1+1)) / (f(qi,D) + k1 × (1-b + b×|D|/avgdl))
 *
 * The formula and the k1/b constants live in sqliteIndex.js, so the in-memory
 * path and the SQL path cannot diverge.
 */
import { bm25Score } from './sqliteIndex.js';

/**
 * Generate n-gram tokens from a string
 * @param {string} str - Input string
 * @param {number} n - N-gram size
 * @returns {string[]} Array of n-gram tokens
 */
function generateNGram(str, n) {
    if (str.length < n) {
        return str.length > 0 ? [str] : [];
    }
    const tokens = [];
    for (let i = 0; i <= str.length - n; i++) {
        tokens.push(str.substring(i, i + n));
    }
    return tokens;
}

/**
 * 清洗文本：去除符号和空格（与查询端统一）
 * @param {string} text - Input text
 * @returns {string} Cleaned text
 */
function cleanText(text) {
    if (!text || typeof text !== 'string') {
        return '';
    }
    return text
        .replace(/[\u3000-\u303f\uff00-\uffef!@#$%^&*()=\[\]{}|;':",.\/<>?`~\\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * 索引时切片预处理
 * 遵循《苦涩的教训》：统一 2~(n-1) gram，无语言知识
 * @param {string} text - Input text
 * @returns {string[]} Tokenized terms
 */
function tokenizeForIndex(text) {
    const cleaned = cleanText(text);

    if (!cleaned) {
        return [];
    }

    const tokens = new Set();

    // Full text for exact matching
    tokens.add(cleaned);

    // Incremental n-gram: avoid O(n²) explosion for short texts
    // n<=2: 全词 only (already added)
    // n=3: 全词 + 2-gram
    // n=4: 全词 + 2-gram + 3-gram
    // n>=5: 全词 + 2-gram + 3-gram + 4-gram
    if (cleaned.length >= 3) {
        generateNGram(cleaned, 2).forEach(t => tokens.add(t));
    }
    if (cleaned.length >= 4) {
        generateNGram(cleaned, 3).forEach(t => tokens.add(t));
    }
    if (cleaned.length >= 5) {
        generateNGram(cleaned, 4).forEach(t => tokens.add(t));
    }

    return Array.from(tokens);
}

// Extract atomic tokens from entityType multi-dimensional paths.
// e.g. '/社会学/人物/|/经济学/人物/' → ['社会学', '人物', '经济学', '/社会学/人物/', '/经济学/人物/']
function tokenizeEntityTypePath(typeStr) {
    if (!typeStr || (!typeStr.includes('/') && !typeStr.includes('|'))) return [];
    const tokens = new Set();
    const paths = typeStr.split('|').map(p => p.trim()).filter(Boolean);
    for (const p of paths) {
        tokens.add(p);
        p.split('/').filter(Boolean).forEach(n => tokens.add(n));
    }
    return Array.from(tokens);
}

/**
 * Extract **XX** bold markers from text
 * Returns array of XX content (without ** delimiters)
 */
function extractBoldTokens(text) {
    if (!text || typeof text !== 'string') return [];
    const tokens = [];
    const regex = /\*\*([^*]+)\*\*/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
        tokens.push(match[1].trim());
    }
    return tokens.filter(Boolean);
}

/**
 * BM25 implementation that handles n-grams directly
 */
export class NaturalTfIdfSearcher {
    constructor(options = {}) {
        this.documents = new Map(); // docId -> { entityName, field, content, tokens: Set }
        this.docIdToIndex = new Map(); // docId -> numeric index
        this.indexToDocId = []; // numeric index -> docId
        this.entityIndex = new Map(); // entityName -> Set of docIds

        // Inverted index: token -> { docId -> count }
        this.invertedIndex = new Map(); // token -> Map(docId -> count)

        // Document frequency: token -> number of documents containing token
        this.docFrequency = new Map(); // token -> count

        // Total number of documents
        this.totalDocs = 0;
        
        // BM25 specific: document lengths for length normalization
        this.docLengths = new Map(); // docId -> token count
        this.avgDocLength = 0;       // Average document length
        
        // Bold token boost map: docId -> Set of bold tokens
        this.boldDocTokens = new Map();

        // Index built flag
        this.indexBuilt = false;

        this.options = {
            // Field weights - use passed value or fallback to empty (inherit from HybridSearchService)
            fieldWeights: options.fieldWeights || {},
            ...options
        };
    }

    /**
      * Build index from entities and observations
      */
    buildIndex(entities, observations) {
        // Clear existing index
        this.documents.clear();
        this.docIdToIndex.clear();
        this.indexToDocId = [];
        this.entityIndex.clear();
        this.invertedIndex.clear();
        this.docFrequency.clear();
        this.docLengths.clear();
        this.boldDocTokens.clear();

        // Build observation content lookup
        const obsContentMap = new Map();
        observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });

        // Index entity names
        entities.forEach(entity => {
            this._addDocument(entity.name, entity.name, 'name', entity);
        });

        // Index entity types (with multi-dimensional path tokenization)
        entities.forEach(entity => {
            if (entity.entityType) {
                const pathTokens = tokenizeEntityTypePath(entity.entityType);
                this._addDocument(entity.entityType, entity.name, 'entityType', entity, null, pathTokens);
            }
        });

        // Index definitions
        entities.forEach(entity => {
            if (entity.definition) {
                this._addDocument(entity.definition, entity.name, 'definition', entity);
            }
        });

        // Index definition sources
        entities.forEach(entity => {
            if (entity.definitionSource) {
                this._addDocument(entity.definitionSource, entity.name, 'definitionSource', entity);
            }
        });

        // Index observation content
        entities.forEach(entity => {
            (entity.observationIds || []).forEach(obsId => {
                const content = obsContentMap.get(obsId);
                if (content) {
                    this._addDocument(content, entity.name, 'observation', entity, obsId);
                }
            });
        });

        // Calculate document frequency for each token
        this.invertedIndex.forEach((docMap, token) => {
            this.docFrequency.set(token, docMap.size);
        });

        this.totalDocs = this.indexToDocId.length;
        
        // Calculate BM25-specific statistics
        this._calculateDocLengths();
        
        // Mark index as built (even if empty)
        this.indexBuilt = true;
    }

    /**
     * Build the same index into SQLite instead of the heap.
     *
     * The traversal order and the tokenization are identical to buildIndex() -
     * both call the same three helpers - so a document lands with the same docId,
     * the same token set and the same length in either target.
     *
     * @param {import('./sqliteIndex.js').SqliteIndex} sqlite
     * @param {Array} entities
     * @param {Array} observations
     * @param {string} fingerprint
     */
    buildIndexToSql(sqlite, entities, observations, fingerprint) {
        const obsContentMap = new Map();
        observations.forEach(obs => obsContentMap.set(obs.id, obs.content));

        const add = (content, entityName, field, observationId = null, extraTokens = []) => {
            const docId = field === 'observation'
                ? 'obs:' + observationId
                : 'entity:' + entityName + ':' + field;
            const boldTokens = extractBoldTokens(content).map((t) => t.toLowerCase());
            const cleanContent = content.replace(/\*\*[^*]+\*\*/g, '');
            const tokens = new Set([
                ...tokenizeForIndex(cleanContent.toLowerCase()), ...extraTokens, ...boldTokens
            ]);
            sqlite.addDocument({ docId, entityName, field, tokens, boldTokens });
        };

        sqlite.beginBuild();
        try {
            entities.forEach(e => add(e.name, e.name, 'name'));
            entities.forEach(e => {
                if (!e.entityType) return;
                add(e.entityType, e.name, 'entityType', null, tokenizeEntityTypePath(e.entityType));
            });
            entities.forEach(e => {
                if (e.definition) add(e.definition, e.name, 'definition');
            });
            entities.forEach(e => {
                if (e.definitionSource) add(e.definitionSource, e.name, 'definitionSource');
            });
            entities.forEach(e => {
                (e.observationIds || []).forEach(obsId => {
                    const content = obsContentMap.get(obsId);
                    if (content) add(content, e.name, 'observation', obsId);
                });
            });
            sqlite.commitBuild(fingerprint);
        } catch (error) {
            sqlite.abortBuild();
            throw error;
        }

        const stats = sqlite.getStats();
        this.totalDocs = stats.totalDocs;
        this.avgDocLength = stats.avgDocLength;
        this.indexBuilt = true;
    }

    /**
     * Index one entity into SQLite, replacing its previous documents.
     *
     * The tokenization is the same three helpers buildIndexToSql uses, so an
     * incrementally updated entity is tokenized exactly like a rebuilt one.
     *
     * @param {import('./sqliteIndex.js').SqliteIndex} sqlite
     * @param {object} entity
     * @param {Map} obsContentMap
     */
    indexEntityToSql(sqlite, entity, obsContentMap) {
        const add = (content, field, observationId = null, extraTokens = []) => {
            const docId = field === 'observation'
                ? 'obs:' + observationId
                : 'entity:' + entity.name + ':' + field;
            const boldTokens = extractBoldTokens(content).map((t) => t.toLowerCase());
            const cleanContent = content.replace(/\*\*[^*]+\*\*/g, '');
            const tokens = new Set([
                ...tokenizeForIndex(cleanContent.toLowerCase()), ...extraTokens, ...boldTokens
            ]);
            sqlite.upsertDocument({ docId, entityName: entity.name, field, tokens, boldTokens });
        };

        add(entity.name, 'name');
        if (entity.entityType) {
            add(entity.entityType, 'entityType', null, tokenizeEntityTypePath(entity.entityType));
        }
        if (entity.definition) add(entity.definition, 'definition');
        if (entity.definitionSource) add(entity.definitionSource, 'definitionSource');
        for (const obsId of entity.observationIds || []) {
            const content = obsContentMap.get(obsId);
            if (content) add(content, 'observation', obsId);
        }
    }

    /**
     * Serve searches from SQLite instead of the heap.
     * Only the storage of the postings moves; the scoring maths does not.
     * @param {import('./sqliteIndex.js').SqliteIndex} sqlite
     */
    attachSql(sqlite) {
        this.sql = sqlite;
        const stats = sqlite.getStats();
        this.totalDocs = stats.totalDocs;
        this.avgDocLength = stats.avgDocLength;
        this.indexBuilt = true;
    }

    /**
     * Search path over SQLite: candidate documents come from the postings
     * table instead of from a full scan of every entity.
     * @param {Set<string>} queryTokens
     * @param {number} topK
     * @param {number[]} [tokenPenalties]
     */
    _searchSql(queryTokens, topK, tokenPenalties) {
        const rows = this.sql.lookup(queryTokens);
        const tokenList = Array.from(queryTokens);
        const hasPenalties = tokenPenalties && tokenPenalties.length > 0;
        const sqlStats = this.sql.getStats();
        const avgdl = sqlStats.avgDocLength;
        const N = sqlStats.totalDocs;

        // Group by document first: a document's tokens are summed before the
        // "did this field match at all" test, exactly as the heap path does.
        const perDoc = new Map();
        for (const row of rows) {
            const position = tokenList.indexOf(row.token);
            const penalty = hasPenalties && position >= 0 && tokenPenalties[position] !== undefined
                ? tokenPenalties[position]
                : 1.0;
            const score = bm25Score({
                f: 1, df: row.df, len: row.len, avgdl, N, bold: row.bold
            }) * penalty;
            // Keyed by entity too: a shared observation belongs to every entity
            // that references it, and each of them scores it separately.
            const key = row.entityName + '\u0000' + row.docId;
            let doc = perDoc.get(key);
            if (!doc) {
                doc = { entityName: row.entityName, field: row.field, score: 0 };
                perDoc.set(key, doc);
            }
            doc.score += score;
        }

        const entityScores = new Map();
        for (const doc of perDoc.values()) {
            if (doc.score <= 0) continue;
            const weight = this.options.fieldWeights[doc.field] || 1.0;
            const weighted = doc.score * weight;
            let entry = entityScores.get(doc.entityName);
            if (!entry) {
                entry = { entityName: doc.entityName, totalScore: 0, fieldScores: new Map() };
                entityScores.set(doc.entityName, entry);
            }
            entry.totalScore += weighted;
            const field = entry.fieldScores.get(doc.field) || { field: doc.field, score: 0 };
            field.score += weighted;
            entry.fieldScores.set(doc.field, field);
        }

        const maxScore = Math.max(
            ...Array.from(entityScores.values()).map(e => e.totalScore),
            0.001
        );

        return Array.from(entityScores.values())
            .map(entry => ({
                entityName: entry.entityName,
                score: entry.totalScore,
                normalizedScore: entry.totalScore / maxScore,
                matchedFields: Array.from(entry.fieldScores.values())
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topK);
    }

    /**
      * Add a document to the index
      */
    _addDocument(content, entityName, field, original, observationId = null, extraTokens = []) {
        const docId = field === 'observation'
            ? `obs:${observationId}`
            : `entity:${entityName}:${field}`;

        const index = this.indexToDocId.length;

        // Extract **XX** bold markers before n-gram tokenization
        const boldTokens = extractBoldTokens(content).map((t) => t.toLowerCase());
        const cleanContent = content.replace(/\*\*[^*]+\*\*/g, '');

        // Generate n-gram tokens + extra tokens (e.g. entityType path nodes) + bold atomic tokens
        const tokens = new Set([...tokenizeForIndex(cleanContent.toLowerCase()), ...extraTokens, ...boldTokens]);

        // Store bold tokens for scoring boost
        if (boldTokens.length > 0) {
            this.boldDocTokens.set(docId, new Set(boldTokens));
        }

        this.documents.set(docId, {
            entityName,
            field,
            original,
            content,
            tokens
        });

        this.docIdToIndex.set(docId, index);
        this.indexToDocId.push(docId);
        this._addToEntityIndex(entityName, docId);

        // Add to inverted index
        tokens.forEach(token => {
            if (!this.invertedIndex.has(token)) {
                this.invertedIndex.set(token, new Map());
            }
            const docMap = this.invertedIndex.get(token);
            docMap.set(docId, (docMap.get(docId) || 0) + 1);
        });
    }

    /**
      * Add document to entity index
      */
    _addToEntityIndex(entityName, docId) {
        if (!this.entityIndex.has(entityName)) {
            this.entityIndex.set(entityName, new Set());
        }
        this.entityIndex.get(entityName).add(docId);
    }

    /**
      * Calculate BM25 score for a token in a document
      * BM25 formula: IDF × (f × (k1+1)) / (f + k1 × (1-b + b×|D|/avgdl))
      */
    _bm25(token, docId) {
        const doc = this.documents.get(docId);
        if (!doc || !doc.tokens.has(token)) {
            return 0;
        }

        // The formula itself lives in sqliteIndex.js so the SQL path and this
        // path score identically; only the inputs are gathered here.
        return bm25Score({
            f: doc.tokens.has(token) ? 1 : 0,
            df: this.docFrequency.get(token) || 1,
            len: this.docLengths.get(docId) || 1,
            avgdl: this.avgDocLength,
            N: this.totalDocs,
            bold: this.boldDocTokens.get(docId)?.has(token) || false
        });
    }

    /**
      * Calculate document lengths for BM25 normalization
      */
    _calculateDocLengths() {
        let totalLength = 0;
        this.documents.forEach((doc, docId) => {
            const length = doc.tokens.size;
            this.docLengths.set(docId, length);
            totalLength += length;
        });
        this.avgDocLength = this.totalDocs > 0 ? totalLength / this.totalDocs : 1;
    }

    /**
      * Compute BM25 mean similarity between two indexed documents
      * Sim(A→B) = Σ BM25(g, B) / |Grams(A)|
      * Returns max(Sim(A→B), Sim(B→A)) for symmetry
      */
    computeDocSimilarity(docIdA, docIdB) {
        const docA = this.documents.get(docIdA);
        const docB = this.documents.get(docIdB);
        if (!docA || !docB) return 0;

        const tokensA = Array.from(docA.tokens);
        const tokensB = Array.from(docB.tokens);
        if (tokensA.length === 0 || tokensB.length === 0) return 0;

        const simAB = tokensA.reduce((sum, t) => sum + this._bm25(t, docIdB), 0) / tokensA.length;
        const simBA = tokensB.reduce((sum, t) => sum + this._bm25(t, docIdA), 0) / tokensB.length;

        return Math.max(simAB, simBA);
    }

    /**
      * Legacy method - now uses BM25 internally
      * Kept for backward compatibility
      */
    _tfidf(token, docId) {
        return this._bm25(token, docId);
    }

    /**
      * Search using BM25
       * @param {string} query - Search query (used for debug/info if tokens provided)
       * @param {object} options - Search options
       * @param {string[]} [options.tokens] - Pre-tokenized query tokens (to use penalties)
       * @param {number[]} [options.tokenPenalties] - Penalties for each token (aligned with tokens array)
       * @param {number} [options.topK=100] - Number of results to return
       */
    search(query, options = {}) {
        // Index is considered "built" if buildIndex was called (even if empty)
        // We track this via a separate flag instead of checking indexToDocId.length
        if (!this.indexBuilt) {
            throw new Error('Index not built. Call buildIndex() first.');
        }

        const { topK = 100, tokens: providedTokens, tokenPenalties } = options;

        // Use provided tokens or generate new ones
        const queryTokens = providedTokens
            ? new Set(providedTokens.map(t => t.toLowerCase()))
            : new Set(tokenizeForIndex(query.toLowerCase()));

        if (queryTokens.size === 0) {
            return [];
        }

        // SQLite-backed index: candidates come from the postings table instead of
        // a full scan of every entity. Scores are produced by the same formula.
        if (this.sql) {
            return this._searchSql(queryTokens, topK, tokenPenalties);
        }

        // Calculate scores for each entity
        const entityScores = new Map();

        this.entityIndex.forEach((docIds, entityName) => {
            let totalScore = 0;
            const fieldScores = new Map();

            // Calculate BM25 for each query token across all docs of this entity
            docIds.forEach(docId => {
                const doc = this.documents.get(docId);
                if (!doc) return;

                const field = doc.field;
                let docScore = 0;

                // Apply token penalties if provided
                const hasPenalties = tokenPenalties && tokenPenalties.length > 0;
                
                queryTokens.forEach((token, index) => {
                    const bm25Score = this._bm25(token, docId);
                    // Apply token penalty if available
                    const penalty = hasPenalties && tokenPenalties[index] !== undefined
                        ? tokenPenalties[index]
                        : 1.0;
                    docScore += bm25Score * penalty;
                });

                // Only add this field's contribution if it actually has matches
                if (docScore > 0) {
                    // Apply field weight
                    const weight = this.options.fieldWeights[field] || 1.0;
                    const weightedScore = docScore * weight;
                    totalScore += weightedScore;

                    if (!fieldScores.has(field)) {
                        fieldScores.set(field, { field, score: 0 });
                    }
                    fieldScores.get(field).score += weightedScore;
                }
            });

            if (totalScore > 0) {
                entityScores.set(entityName, {
                    entityName,
                    totalScore,
                    fieldScores: Array.from(fieldScores.values())
                });
            }
        });

        // Normalize scores
        const maxScore = Math.max(
            ...Array.from(entityScores.values()).map(e => e.totalScore),
            0.001
        );

        const normalizedResults = Array.from(entityScores.values())
            .map(entry => ({
                entityName: entry.entityName,
                score: entry.totalScore,
                normalizedScore: entry.totalScore / maxScore,
                matchedFields: entry.fieldScores.map(f => ({
                    field: f.field,
                    score: f.score
                }))
            }))
            .sort((a, b) => b.score - a.score);

        return normalizedResults.slice(0, topK);
    }

    /**
      * Calculate index size in bytes
      */
    getIndexSize() {
        let bytes = 0;

        // documents: Map<docId, { entityName, field, content, tokens: Set }>
        this.documents.forEach((doc, docId) => {
            bytes += String(docId).length;
            bytes += doc.entityName.length;
            bytes += doc.field.length;
            bytes += doc.content.length;
            if (doc.tokens instanceof Set) {
                doc.tokens.forEach(token => { bytes += token.length; });
            }
        });

        // docIdToIndex: Map
        this.docIdToIndex.forEach((v, k) => {
            bytes += String(k).length + String(v).length;
        });

        // indexToDocId: Array
        this.indexToDocId.forEach(id => { bytes += String(id).length; });

        // entityIndex: Map<entityName, Set<docId>>
        this.entityIndex.forEach((docIds, entityName) => {
            bytes += entityName.length;
            docIds.forEach(id => { bytes += String(id).length; });
        });

        // invertedIndex: Map<token, Map<docId, count>>
        this.invertedIndex.forEach((docMap, token) => {
            bytes += token.length;
            docMap.forEach((count, docId) => {
                bytes += String(docId).length + 8; // number bytes
            });
        });

        // docFrequency: Map<token, count>
        this.docFrequency.forEach((count, token) => {
            bytes += token.length + 8;
        });

        // docLengths: Map<docId, length>
        this.docLengths.forEach((len, docId) => {
            bytes += String(docId).length + 8;
        });

        return bytes;
    }

    /**
      * Get index statistics
      */
    getStats() {
        return {
            totalDocuments: this.documents.size,
            totalTokens: this.invertedIndex.size,
            avgDocLength: this.avgDocLength,
            fieldWeights: this.options.fieldWeights,
            indexSizeBytes: this.getIndexSize()
        };
    }
}
