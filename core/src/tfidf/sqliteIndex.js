/**
 * SQLite-backed search index.
 *
 * The JSONL log stays the source of truth: this database is a derived cache
 * that can be deleted at any time and rebuilt from memory.jsonl.
 *
 * Every id in the hot tables is an integer. The first version stored the token,
 * the doc id and the entity name as text in every posting row: that produced a
 * 92 MB database for 1.9 MB of data and took 26 s to build. Tokens, documents
 * and entities each get a dictionary table, so a posting is two integers.
 *
 * Only one record of truth exists for the BM25 formula - bm25Score() below -
 * and both the in-memory searcher and the SQL path call it.
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

/** Bumped whenever the schema changes; a mismatch forces a full rebuild. */
export const INDEX_SCHEMA_VERSION = '2';

/**
 * BM25 parameters. These are the values the in-memory searcher has always used;
 * they live here so the two paths cannot drift apart.
 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.5;

const SCHEMA = [
    'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
    'CREATE TABLE IF NOT EXISTS tokens (id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE);',
    'CREATE TABLE IF NOT EXISTS entities (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);',
    'CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL UNIQUE, ' +
        'entity_name TEXT NOT NULL, field TEXT NOT NULL, len INTEGER NOT NULL);',
    'CREATE TABLE IF NOT EXISTS doc_entities (doc_id INTEGER NOT NULL, ' +
        'entity_id INTEGER NOT NULL, PRIMARY KEY (doc_id, entity_id)) WITHOUT ROWID;',
    'CREATE TABLE IF NOT EXISTS postings (token_id INTEGER NOT NULL, ' +
        'doc_id INTEGER NOT NULL, PRIMARY KEY (token_id, doc_id)) WITHOUT ROWID;',
    'CREATE TABLE IF NOT EXISTS df (token_id INTEGER PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;',
    'CREATE TABLE IF NOT EXISTS bold (doc_id INTEGER NOT NULL, ' +
        'token_id INTEGER NOT NULL, PRIMARY KEY (doc_id, token_id)) WITHOUT ROWID;',
    'CREATE INDEX IF NOT EXISTS idx_de_entity ON doc_entities(entity_id);'
].join('\n');

/**
 * The one BM25 formula this project has.
 *
 * Term frequency is binary on purpose: a token either appears in a document or
 * it does not. That is what the in-memory searcher has always done
 * (f = doc.tokens.has(token) ? 1 : 0), and the postings table stores the same
 * thing, so both paths produce identical scores for identical input.
 *
 * @param {object} p
 * @param {number} p.f - term frequency in this document (0 or 1)
 * @param {number} p.df - number of documents containing the token
 * @param {number} p.len - token count of this document
 * @param {number} p.avgdl - average document length across the whole index
 * @param {number} p.N - total documents in the index
 * @param {boolean} p.bold - whether the token was written as **bold**
 * @returns {number} BM25 contribution, 0 when the token is absent
 */
export function bm25Score({ f, df, len, avgdl, N, bold }) {
    if (f <= 0) return 0;

    const idf = Math.log((N - df + 0.5) / (df + 0.5));
    const numerator = f * (BM25_K1 + 1);
    const denominator = f + BM25_K1 * (1 - BM25_B + (BM25_B * (len / avgdl)));
    const boost = bold ? 1.5 : 1.0;

    return idf * (numerator / denominator) * boost;
}

/**
 * Content fingerprint of the JSONL the index was built from.
 * mtime cannot be used: git checkout and archive extraction both move it.
 * @param {string} jsonl - raw file contents
 */
export function fingerprintOf(jsonl) {
    return createHash('sha256').update(jsonl).digest('hex');
}

export class SqliteIndex {
    /**
     * @param {string} dbPath - path to the .sqlite file
     */
    constructor(dbPath) {
        this.dbPath = dbPath;
        this.db = null;
        this.stmt = {};
        this._stats = { totalDocs: 0, avgDocLength: 1, entityCount: 0 };
        this._pendingDf = null;
        this._pending = null;
        this._seenDocs = null;
        this._tokenIds = null;
        this._entityIds = null;
        this._docIds = null;
        this._nextDoc = 0;
    }

    open() {
        if (this.db) return this;
        this.db = new DatabaseSync(this.dbPath);
        // The database is a rebuildable cache, so durability is not worth the
        // write cost: a torn index is detected by the fingerprint and rebuilt.
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA synchronous = OFF');
        this.db.exec('PRAGMA temp_store = MEMORY');
        this.db.exec('PRAGMA cache_size = -65536');
        this.db.exec(SCHEMA);
        this._prepare();
        this._loadStats();
        return this;
    }

    _prepare() {
        const db = this.db;
        this.stmt.getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
        this.stmt.setMeta = db.prepare(
            'INSERT INTO meta (key, value) VALUES (?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        this.stmt.findToken = db.prepare('SELECT id FROM tokens WHERE token = ?');
        this.stmt.addToken = db.prepare('INSERT INTO tokens (token) VALUES (?)');
        this.stmt.findEntity = db.prepare('SELECT id FROM entities WHERE name = ?');
        this.stmt.addEntity = db.prepare('INSERT INTO entities (name) VALUES (?)');
        this.stmt.insertDoc = db.prepare(
            'INSERT INTO docs (id, doc_id, entity_name, field, len) VALUES (?, ?, ?, ?, ?)'
        );
        this.stmt.updateDoc = db.prepare(
            'UPDATE docs SET entity_name = ?, field = ?, len = ? WHERE id = ?'
        );
        this.stmt.insertDocEntity = db.prepare(
            'INSERT OR IGNORE INTO doc_entities (doc_id, entity_id) VALUES (?, ?)'
        );
        this.stmt.insertPosting = db.prepare(
            'INSERT OR IGNORE INTO postings (token_id, doc_id) VALUES (?, ?)'
        );
        this.stmt.insertDf = db.prepare(
            'INSERT INTO df (token_id, n) VALUES (?, ?) ' +
            'ON CONFLICT(token_id) DO UPDATE SET n = excluded.n'
        );
        this.stmt.insertBold = db.prepare(
            'INSERT OR IGNORE INTO bold (doc_id, token_id) VALUES (?, ?)'
        );
        // One row per (token, document, entity that references it). The join on
        // doc_entities is what gives a shared observation to every entity.
        this.stmt.postings = db.prepare(
            'SELECT d.doc_id AS docId, e.name AS entityName, d.field AS field, ' +
            'd.len AS len, COALESCE(f.n, 1) AS df, ' +
            'CASE WHEN b.doc_id IS NULL THEN 0 ELSE 1 END AS bold ' +
            'FROM postings p ' +
            'JOIN docs d ON d.id = p.doc_id ' +
            'JOIN doc_entities de ON de.doc_id = p.doc_id ' +
            'JOIN entities e ON e.id = de.entity_id ' +
            'LEFT JOIN df f ON f.token_id = p.token_id ' +
            'LEFT JOIN bold b ON b.doc_id = p.doc_id AND b.token_id = p.token_id ' +
            'WHERE p.token_id = ?'
        );
        this.stmt.allDocs = db.prepare(
            'SELECT doc_id AS docId, entity_name AS entityName, field, len FROM docs'
        );
        this.stmt.entityCount = db.prepare('SELECT COUNT(*) AS n FROM entities');
    }

    _loadStats() {
        const total = this.stmt.getMeta.get('totalDocs');
        const avg = this.stmt.getMeta.get('avgDocLength');
        const entities = this.stmt.entityCount.get();
        this._stats = {
            totalDocs: total ? Number(total.value) : 0,
            avgDocLength: avg ? Number(avg.value) : 1,
            entityCount: entities ? entities.n : 0
        };
    }

    _tokenId(token) {
        const cached = this._tokenIds.get(token);
        if (cached !== undefined) return cached;
        try {
            const row = this.stmt.addToken.run(token);
            const id = Number(row.lastInsertRowid);
            this._tokenIds.set(token, id);
            return id;
        } catch (error) {
            // The cache is the fast path, not the only path: if the row is
            // already there (an earlier build that was not cleared), read it back.
            const found = this.stmt.findToken.get(token);
            if (found) {
                this._tokenIds.set(token, found.id);
                return found.id;
            }
            throw error;
        }
    }

    _entityId(name) {
        const cached = this._entityIds.get(name);
        if (cached !== undefined) return cached;
        const row = this.stmt.addEntity.run(name);
        const id = Number(row.lastInsertRowid);
        this._entityIds.set(name, id);
        return id;
    }

    /** Start a fresh build: clears every row, then expects addDocument(). */
    beginBuild() {
        this.db.exec('BEGIN IMMEDIATE');
        for (const table of ['meta', 'tokens', 'entities', 'docs', 'doc_entities',
            'postings', 'df', 'bold']) {
            this.db.exec('DELETE FROM ' + table);
        }
        this._pendingDf = new Map();
        this._pending = { docs: 0, totalLen: 0 };
        this._seenDocs = new Set();
        this._tokenIds = new Map();
        this._entityIds = new Map();
        this._docIds = new Map();
        this._nextDoc = 0;
    }

    /**
     * Add one indexed document.
     * @param {object} doc
     * @param {string} doc.docId
     * @param {string} doc.entityName
     * @param {string} doc.field
     * @param {Set<string>} doc.tokens
     * @param {string[]} [doc.boldTokens]
     */
    addDocument({ docId, entityName, field, tokens, boldTokens }) {
        // A document shared by several entities is visited once per entity by
        // the heap index: the bucket is overwritten, the postings are counted
        // once, but totalDocs keeps every visit. Reproduce that exactly.
        const firstVisit = !this._seenDocs.has(docId);
        this._seenDocs.add(docId);
        const entityId = this._entityId(entityName);

        let docIdNum;
        if (firstVisit) {
            docIdNum = this._nextDoc++;
            this.stmt.insertDoc.run(docIdNum, docId, entityName, field, tokens.size);
            this._docIds.set(docId, docIdNum);
            this._pending.totalLen += tokens.size;
        } else {
            docIdNum = this._docIds.get(docId);
            this.stmt.updateDoc.run(entityName, field, tokens.size, docIdNum);
        }
        this.stmt.insertDocEntity.run(docIdNum, entityId);

        const df = this._pendingDf;
        for (const token of tokens) {
            const tokenId = this._tokenId(token);
            this.stmt.insertPosting.run(tokenId, docIdNum);
            if (firstVisit) df.set(tokenId, (df.get(tokenId) || 0) + 1);
        }
        for (const token of boldTokens || []) {
            this.stmt.insertBold.run(docIdNum, this._tokenId(token));
        }
        this._pending.docs += 1;
    }

    /**
     * Finish a build: write df totals, aggregate stats and the fingerprint.
     * @param {string} fingerprint
     */
    commitBuild(fingerprint) {
        for (const [tokenId, n] of this._pendingDf) {
            this.stmt.insertDf.run(tokenId, n);
        }
        const docs = this._pending.docs;
        const avg = docs > 0 ? this._pending.totalLen / docs : 1;
        this.db.exec('DELETE FROM meta');
        this.stmt.setMeta.run('totalDocs', String(docs));
        this.stmt.setMeta.run('avgDocLength', String(avg));
        this.stmt.setMeta.run('fingerprint', fingerprint);
        this.stmt.setMeta.run('schemaVersion', INDEX_SCHEMA_VERSION);
        this.stmt.setMeta.run('builtAt', new Date().toISOString());
        this.db.exec('COMMIT');
        this._pendingDf = null;
        this._pending = null;
        this._seenDocs = null;
        this._tokenIds = null;
        this._entityIds = null;
        this._docIds = null;
        this._loadStats();
    }

    abortBuild() {
        try {
            this.db.exec('ROLLBACK');
        } catch {
            // already rolled back
        }
        this._pendingDf = null;
        this._pending = null;
        this._seenDocs = null;
    }

    /** @returns {string|null} fingerprint of the data this index was built from */
    getFingerprint() {
        const row = this.stmt.getMeta.get('fingerprint');
        return row ? row.value : null;
    }

    getSchemaVersion() {
        const row = this.stmt.getMeta.get('schemaVersion');
        return row ? row.value : null;
    }

    /**
     * Is this index usable for the given fingerprint?
     * @param {string} fingerprint
     * @returns {boolean}
     */
    isFresh(fingerprint) {
        if (this.getSchemaVersion() !== INDEX_SCHEMA_VERSION) return false;
        if (this._stats.totalDocs === 0) return false;
        return this.getFingerprint() === fingerprint;
    }

    /**
     * Every (token, document, entity) row for the query tokens.
     * @param {Iterable<string>} tokens
     * @returns {Array<object>}
     */
    lookup(tokens) {
        const out = [];
        for (const token of tokens) {
            const found = this.stmt.findToken.get(token);
            if (!found) continue;
            for (const row of this.stmt.postings.all(found.id)) {
                out.push({
                    token,
                    docId: row.docId,
                    entityName: row.entityName,
                    field: row.field,
                    len: row.len,
                    df: row.df,
                    bold: row.bold === 1
                });
            }
        }
        return out;
    }

    /** All indexed documents (used by the dedup similarity path). */
    allDocuments() {
        return this.stmt.allDocs.all();
    }

    getStats() {
        return { ...this._stats };
    }

    close() {
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }
}
