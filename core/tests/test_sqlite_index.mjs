/**
 * Guard: the SQLite-backed index must score exactly like the heap index.
 *
 * The search always had two potential sources of truth: the postings it scans
 * and the formula it applies. This test pins both. Any difference in the
 * returned entities, their order, or their normalised scores fails the run.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NaturalTfIdfSearcher } from '../src/tfidf/bm25Search.js';
import { SqliteIndex, bm25Score, INDEX_SCHEMA_VERSION } from '../src/tfidf/sqliteIndex.js';

const FIELD_WEIGHTS = {
    name: 5.0, entityType: 2.5, definition: 2.5, definitionSource: 1.5, observation: 1.0
};

const entities = [
    {
        name: '游戏设计的投入-产出-体验平衡理论',
        entityType: '/游戏设计/理论/投入-产出-体验/',
        definition: '玩家在游戏中的资源投入、获得的产出与主观体验需要同时成立。',
        definitionSource: '设计笔记',
        observationIds: ['obs1', 'obs2']
    },
    {
        name: 'IOE 框架',
        entityType: '/框架/评估/',
        definition: '**IOE** 是投入-产出-体验三个维度的缩写，用于横向比较。',
        definitionSource: '内部文档',
        observationIds: ['obs2', 'obs3']
    },
    {
        name: '边界注意',
        entityType: '/写作/规范/',
        definition: '批判之前先看对方是否已经画过线，避免打他自己划掉的界。',
        definitionSource: '写作手册',
        observationIds: []
    }
];

const observations = [
    { id: 'obs1', content: '投入是时间与金钱，产出是成就，体验是心流。' },
    { id: 'obs2', content: 'IOE 三个维度需要同时平衡，否则玩家会流失。' },
    { id: 'obs3', content: '**边界注意** 在批判之前先看对方是否画过线。' }
];

const QUERIES = [
    'IOE', '投入', '平衡', '框架', '边界', '设计', '产出 体验', '写作', 'IOE 框架'
];

const SUFFIXES = ["", "-wal", "-shm"];

let passed = 0;
let failed = 0;

function check(label, fn) {
    try {
        fn();
        console.log('  \u2705 ' + label);
        passed += 1;
    } catch (error) {
        console.log('  \u274c ' + label);
        console.log('     ' + error.message);
        failed += 1;
    }
}

// Keep the database inside the workspace: os.tmpdir() is redirected to a
// sandbox-private directory in some launchers, where SQLite cannot create files.
const tmpDir = path.join(process.cwd(), 'test_cache');
fs.mkdirSync(tmpDir, { recursive: true });
const tmpFile = path.join(tmpDir, 'index-test-' + process.pid + '.sqlite');
for (const suffix of SUFFIXES) {
    try { fs.unlinkSync(tmpFile + suffix); } catch { /* not there */ }
}

const heap = new NaturalTfIdfSearcher({ fieldWeights: FIELD_WEIGHTS });
heap.buildIndex(entities, observations);

const sqlite = new SqliteIndex(tmpFile).open();
const sqlSearcher = new NaturalTfIdfSearcher({ fieldWeights: FIELD_WEIGHTS });
sqlSearcher.buildIndexToSql(sqlite, entities, observations, 'fixture-fingerprint');
sqlSearcher.attachSql(sqlite);

console.log('=== 1. 两条路径打分一致 ===');
for (const query of QUERIES) {
    check(
        'query: ' + query + ' (' + heap.search(query, { topK: 50 }).length + ' 条)',
        () => {
            const a = heap.search(query, { topK: 50 });
            const b = sqlSearcher.search(query, { topK: 50 });
            assert.strictEqual(a.length, b.length,
                '结果数不同: heap=' + a.length + ' sql=' + b.length);
            for (let i = 0; i < a.length; i += 1) {
                assert.strictEqual(a[i].entityName, b[i].entityName,
                    '第 ' + i + ' 位实体不同: ' + a[i].entityName + ' vs ' + b[i].entityName);
                assert.ok(Math.abs(a[i].normalizedScore - b[i].normalizedScore) < 1e-9,
                    '第 ' + i + ' 位分数不同: ' + a[i].normalizedScore + ' vs '
                    + b[i].normalizedScore);
                assert.strictEqual(
                    a[i].matchedFields.map(f => f.field).sort().join(),
                    b[i].matchedFields.map(f => f.field).sort().join(),
                    '第 ' + i + ' 位命中字段不同'
                );
            }
        }
    );
}

console.log('=== 2. 带 penalty 的调用一致 ===');
check('penalty 0.5 作用一致', () => {
    const a = heap.search('IOE', { topK: 50, tokens: ['IOE'], tokenPenalties: [0.5] });
    const b = sqlSearcher.search('IOE', { topK: 50, tokens: ['IOE'], tokenPenalties: [0.5] });
    assert.deepStrictEqual(a.map(r => r.entityName), b.map(r => r.entityName));
});

console.log('=== 3. 单 token 分数与公式直算一致 ===');
check('bm25Score 与 _bm25 同值', () => {
    // Take a real document out of the index instead of hard-coding a name: the
    // assertion is about the formula, not about how a docId happens to be spelled.
    const docId = [...heap.documents.keys()]
        .find(key => heap.documents.get(key).tokens.has('ioe'));
    assert.ok(docId, '索引里没有含 IOE 的文档');
    const fromHeap = heap._bm25('ioe', docId);
    const stats = heap.getStats();
    const direct = bm25Score({
        f: 1,
        df: heap.docFrequency.get('ioe') || 1,
        len: heap.docLengths.get(docId) || 1,
        avgdl: stats.avgDocLength,
        // totalDocs, not getStats().totalDocuments: the two differ when a document
        // is shared by several entities, and the scorer uses totalDocs.
        N: heap.totalDocs,
        bold: Boolean(heap.boldDocTokens.get(docId)?.has('ioe'))
    });
    assert.ok(Math.abs(fromHeap - direct) < 1e-12,
        'heap=' + fromHeap + ' direct=' + direct);
});

console.log('=== 4. 指纹与就绪判定 ===');
check('指纹写入后可读回', () => {
    assert.strictEqual(sqlite.getFingerprint(), 'fixture-fingerprint');
});
check('schema 版本匹配', () => {
    assert.strictEqual(sqlite.getSchemaVersion(), INDEX_SCHEMA_VERSION);
});
check('isFresh 对同一指纹返回 true', () => {
    assert.strictEqual(sqlite.isFresh('fixture-fingerprint'), true);
});
check('isFresh 对不同指纹返回 false', () => {
    assert.strictEqual(sqlite.isFresh('other'), false);
});

console.log('=== 5. 重建幂等 ===');
check('重建两次后结果不变', () => {
    const before = sqlSearcher.search('IOE', { topK: 50 }).map(r => r.entityName);
    sqlSearcher.buildIndexToSql(sqlite, entities, observations, 'fixture-fingerprint');
    sqlSearcher.attachSql(sqlite);
    const after = sqlSearcher.search('IOE', { topK: 50 }).map(r => r.entityName);
    assert.deepStrictEqual(before, after);
});

sqlite.close();
for (const suffix of SUFFIXES) {
    try { fs.unlinkSync(tmpFile + suffix); } catch { /* gone */ }
}

console.log('');
console.log('总测试数: ' + (passed + failed));
console.log('通过: ' + passed);
console.log('失败: ' + failed);
process.exit(failed > 0 ? 1 : 0);
