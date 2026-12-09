/**
 * Guard: an incrementally updated index must rank exactly like one rebuilt
 * from scratch on the same data.
 *
 * Every failure mode here looks fine in isolation - a document that was not
 * dropped, a df that was counted twice, a totalDocs that drifted - and only
 * shows up as a different order or a different score. So the assertion is
 * always "incremental result === full-rebuild result".
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { NaturalTfIdfSearcher } from '../src/tfidf/bm25Search.js';
import { SqliteIndex } from '../src/tfidf/sqliteIndex.js';

const FIELD_WEIGHTS = {
    name: 5.0, entityType: 2.5, definition: 2.5, definitionSource: 1.5, observation: 1.0
};

const baseEntities = [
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

const baseObservations = [
    { id: 'obs1', content: '投入是时间与金钱，产出是成就，体验是心流。' },
    { id: 'obs2', content: 'IOE 三个维度需要同时平衡，否则玩家会流失。' },
    { id: 'obs3', content: '**边界注意** 在批判之前先看对方是否画过线。' }
];

const QUERIES = ['IOE', '投入', '平衡', '框架', '边界', '设计', '写作', '新增', '移除'];

const DIR = path.join(process.cwd(), 'test_cache');
fs.mkdirSync(DIR, { recursive: true });
const tag = process.pid + '-' + Date.now();
const fileA = path.join(DIR, 'inc-a-' + tag + '.sqlite');
const fileB = path.join(DIR, 'inc-b-' + tag + '.sqlite');

let passed = 0;
let failed = 0;
function check(label, fn) {
    try {
        fn();
        console.log('  ✅ ' + label);
        passed += 1;
    } catch (error) {
        console.log('  ❌ ' + label);
        console.log('     ' + error.message);
        failed += 1;
    }
}

function obsMap(list) {
    const map = new Map();
    for (const o of list) map.set(o.id, o.content);
    return map;
}

function compare(label, left, right) {
    assert.strictEqual(left.length, right.length,
        label + ': 结果数不同 ' + left.length + ' vs ' + right.length);
    for (let i = 0; i < left.length; i += 1) {
        assert.strictEqual(left[i].entityName, right[i].entityName,
            label + ': 第 ' + i + ' 位不同 ' + left[i].entityName + ' vs ' + right[i].entityName);
        assert.ok(Math.abs(left[i].normalizedScore - right[i].normalizedScore) < 1e-9,
            label + ': 第 ' + i + ' 位分数不同 ' + left[i].normalizedScore +
            ' vs ' + right[i].normalizedScore);
    }
}

const sqlA = new SqliteIndex(fileA).open();
const sA = new NaturalTfIdfSearcher({ fieldWeights: FIELD_WEIGHTS });
sA.buildIndexToSql(sqlA, baseEntities, baseObservations, 'fp-base');
sA.attachSql(sqlA);

console.log('=== 1. 改定义 + 新增 observation：增量 vs 全量 ===');
const entitiesB = baseEntities.map(e => ({ ...e, observationIds: [...e.observationIds] }));
entitiesB[0].definition = '新定义：投入与产出的关系需要体验来校准。';
entitiesB[0].observationIds.push('obs4');
entitiesB[1].observationIds = ['obs3'];            // 共享观察被摘掉
const observationsB = [...baseObservations, { id: 'obs4', content: '新增观察：体验是校准投入产出的唯一标尺。' }];

sqlA.removeEntity(entitiesB[0].name);
sA.indexEntityToSql(sqlA, entitiesB[0], obsMap(observationsB));
sqlA.removeEntity(entitiesB[1].name);
sA.indexEntityToSql(sqlA, entitiesB[1], obsMap(observationsB));

const sqlB = new SqliteIndex(fileB).open();
const sB = new NaturalTfIdfSearcher({ fieldWeights: FIELD_WEIGHTS });
sB.buildIndexToSql(sqlB, entitiesB, observationsB, 'fp-next');
sB.attachSql(sqlB);

for (const query of QUERIES) {
    check('query: ' + query, () => {
        compare(query, sA.search(query, { topK: 50 }), sB.search(query, { topK: 50 }));
    });
}

console.log('=== 2. 聚合统计一致 ===');
check('totalDocs 相同', () => {
    assert.strictEqual(sqlA.getStats().totalDocs, sqlB.getStats().totalDocs);
});
check('avgDocLength 相同', () => {
    const a = sqlA.getStats().avgDocLength;
    const b = sqlB.getStats().avgDocLength;
    assert.ok(Math.abs(a - b) < 1e-9, a + ' vs ' + b);
});
check('df 表无负值或零值', () => {
    const rows = sqlA.db.prepare('SELECT COUNT(*) AS n FROM df WHERE n <= 0').get();
    assert.strictEqual(rows.n, 0);
});

console.log('=== 3. 删除实体：增量 vs 全量 ===');
const entitiesC = entitiesB.filter(e => e.name !== '边界注意');
sqlA.removeEntity('边界注意');
const sqlC = new SqliteIndex(fileA + '-c').open();
const sC = new NaturalTfIdfSearcher({ fieldWeights: FIELD_WEIGHTS });
sC.buildIndexToSql(sqlC, entitiesC, observationsB, 'fp-deleted');
sC.attachSql(sqlC);
for (const query of ['边界', '写作', '规范']) {
    check('query: ' + query, () => {
        compare(query, sA.search(query, { topK: 50 }), sC.search(query, { topK: 50 }));
    });
}

sqlA.close();
sqlB.close();
sqlC.close();
for (const f of [fileA, fileB, fileA + '-c']) {
    for (const sfx of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(f + sfx); } catch { /* gone */ }
    }
}

console.log('');
console.log('总测试数: ' + (passed + failed));
console.log('通过: ' + passed);
console.log('失败: ' + failed);
process.exit(failed > 0 ? 1 : 0);
