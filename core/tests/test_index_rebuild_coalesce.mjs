#!/usr/bin/env node
/**
 * 索引重建合并（coalesced rebuild）回归测试
 *
 * 背景：write 路径每次落盘都会调 rebuildIndex()。旧实现是「前沿触发 + 布尔卫兵」：
 * 定时器 100ms 后就跑，而卫兵只在一次重建「跑完」后才复位。一次全量重建约 1s，
 * 而批次内两项之间的真实工作量只有 ~0.2s —— 于是每一次写入都换来一次全量重建
 * （实测 11 次 updateObservation 提交 ⇄ 11 次 "Index rebuilt"，35MB 索引、约 13s）。
 *
 * 本测试锁定五件事：
 * 1. 一次工具调用内的 N 次写入只触发 1 次重建（trailing debounce 合并）
 * 2. 写入落在构建途中时，那次构建不得把索引标记为 ready（generation 卫兵）
 * 3. 并发 ensureIndex() 共用一次构建，不重复 loadGraph/buildIndex
 * 4. 写入不停歇时重建仍会兜底执行（MAX_DELAY 防饿）
 * 5. updateObservation 批处理只落盘一次（一次 load / 一次 save / 一次 commit）
 */
import { KnowledgeGraphManager } from '../index.js';
import { SearchIntegrator } from '../src/tfidf/searchIntegrator.js';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 与 searchIntegrator.js 的常量保持一致
const IDLE_MS = 500;
const MAX_DELAY_MS = 5000;
const SLACK_MS = 600;

let testIndex = 0;
let passCount = 0;
let failCount = 0;

function assert(condition, message) {
    testIndex++;
    if (condition) {
        passCount++;
        console.log('\u2705 ' + testIndex + '. ' + message);
    } else {
        failCount++;
        console.log('\u274c ' + testIndex + '. ' + message);
    }
}

function section(title) {
    console.log('\n' + '='.repeat(60) + '\n' + title + '\n' + '='.repeat(60));
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// 统计重建次数，同时把这类噪声日志静音（保持输出可读）
let rebuildLogs = 0;
const passthroughError = console.error;
console.error = (...args) => {
    if (String(args[0] ?? '').includes('Index rebuilt')) {
        rebuildLogs++;
        return;
    }
    passthroughError(...args);
};

// 桩 manager：只需要 loadGraph 能被计数，索引内容不重要
function makeStubManager({ delayMs = 20 } = {}) {
    const state = { loads: 0 };
    const graph = { entities: [], observations: [], definitions: [], relations: [] };
    return {
        state,
        memoryFilePath: ':memory:',
        async loadGraph() {
            state.loads++;
            await sleep(delayMs);
            return graph;
        }
    };
}

async function test() {
    section('1. 一次调用内的 N 次写入 -> 1 次重建');
    {
        const manager = makeStubManager();
        const si = new SearchIntegrator(manager);
        await si.ensureIndex();
        const loadsBefore = manager.state.loads;
        rebuildLogs = 0;

        for (let i = 0; i < 5; i++) si.rebuildIndex();
        await sleep(IDLE_MS + SLACK_MS);

        assert(rebuildLogs === 1, '5 次写入只重建 1 次，实际 ' + rebuildLogs);
        assert(manager.state.loads - loadsBefore === 1,
            '只 loadGraph 一次，实际 ' + (manager.state.loads - loadsBefore));
        assert(si.isIndexed === true, '合并后索引恢复 ready');
        si._clearRebuildTimers();          // 清掉残留定时器，避免污染下一个用例
    }

    section('2. 构建途中的写入不得让陈旧构建标记 ready');
    {
        const manager = makeStubManager({ delayMs: 80 });
        const si = new SearchIntegrator(manager);

        const inFlight = si.ensureIndex();
        si.rebuildIndex();                 // 写入落在构建途中
        await inFlight;

        assert(si.isIndexed === false, '陈旧构建结束后索引仍是 stale，未被误标 ready');
        assert(si._rebuildScheduled === true, '自动补排一次重建，不留下永久陈旧的索引');

        await sleep(IDLE_MS + SLACK_MS);
        assert(si.isIndexed === true, '补排的重建让索引自愈');
        si._clearRebuildTimers();
    }

    section('3. 并发 ensureIndex 共用一次构建');
    {
        const manager = makeStubManager({ delayMs: 80 });
        const si = new SearchIntegrator(manager);
        const loadsBefore = manager.state.loads;

        await Promise.all([si.ensureIndex(), si.ensureIndex(), si.ensureIndex()]);

        assert(manager.state.loads - loadsBefore === 1,
            '3 个并发调用只 loadGraph 1 次，实际 ' + (manager.state.loads - loadsBefore));
        assert(si.isIndexed === true, '并发调用后索引 ready');
        si._clearRebuildTimers();
    }

    section('4. 写入不停歇时重建仍兜底执行（防饿）');
    {
        const manager = makeStubManager();
        const si = new SearchIntegrator(manager);
        await si.ensureIndex();
        rebuildLogs = 0;

        const start = Date.now();
        while (Date.now() - start < MAX_DELAY_MS + SLACK_MS) {
            si.rebuildIndex();              // 每 200ms 一次 < IDLE_MS，尾部计时器永远被推后
            await sleep(200);
        }

        assert(rebuildLogs >= 1,
            '持续写入期间仍发生 ' + rebuildLogs + ' 次重建，未被饿死');
        si._clearRebuildTimers();          // 本用例必然留下待跑定时器
    }

    section('5. updateObservation 批处理只落盘一次');
    {
        const memoryDir = path.join(__dirname, 'temp', '.test_coalesce_' + Date.now());
        await fs.mkdir(memoryDir, { recursive: true });
        const km = new KnowledgeGraphManager(path.join(memoryDir, 'memory.jsonl'));
        const si = new SearchIntegrator(km);
        km.searchIntegrator = si;

        await km.createEntity([
            { name: 'Coalesce_A', entityType: 'test', definition: 'a', observations: ['第一段内容'] },
            { name: 'Coalesce_B', entityType: 'test', definition: 'b', observations: ['第二段内容'] }
        ]);

        const graph = await km.loadGraph();
        const obsIds = graph.observations.map(o => o.id);
        assert(obsIds.length === 2, '准备 2 条观察，实际 ' + obsIds.length);
        if (obsIds.length < 2) throw new Error('fixture 不足，无法测试批处理');

        let saves = 0;
        const realSaveGraph = km.saveGraph.bind(km);
        km.saveGraph = async (g) => { saves++; return realSaveGraph(g); };
        rebuildLogs = 0;

        const results = await km.updateObservation(obsIds.map(id => ({
            observationId: id,
            newContent: '批处理后的内容 ' + id
        })));

        assert(results.length === 2, '批处理返回 2 条结果，实际 ' + results.length);
        assert(saves === 1, '2 条更新只 saveGraph 1 次，实际 ' + saves);

        const after = await km.loadGraph();
        const allWritten = after.observations
            .filter(o => obsIds.includes(o.id))
            .every(o => String(o.content).startsWith('批处理后的内容'));
        assert(allWritten, '两条观察的新内容都落盘了（批处理不是只写最后一条）');

        await sleep(IDLE_MS + SLACK_MS);
        assert(rebuildLogs === 1, '整批只重建 1 次索引，实际 ' + rebuildLogs);

        await km.close();
    }

    console.log('\n' + '='.repeat(60));
    console.log('测试结果');
    console.log('='.repeat(60));
    console.log('总测试数: ' + testIndex);
    console.log('\u2705 通过: ' + passCount);
    console.log('\u274c 失败: ' + failCount);
    console.log('通过率: ' + (testIndex ? (passCount / testIndex * 100).toFixed(1) : '0.0') + '%');
    console.log('\n' + passCount + ' passed, ' + failCount + ' failed');
    process.exit(failCount > 0 ? 1 : 0);
}

test().catch((error) => {
    console.error(error);
    process.exit(1);
});
