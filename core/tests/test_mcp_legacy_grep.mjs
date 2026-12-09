#!/usr/bin/env node
/**
 * legacyGrep 观察可见性回归测试
 *
 * 背景：traditionalSearch 曾用 observationIds.slice(0, maxObservationsPerEntity)
 * 按「插入顺序取头部 N 条」再匹配关键词，导致 addObservation 追加到实体尾部的观察
 * 结构性不可达 —— 无论其相关性多高、无论 maxObservationsPerEntity 调到多大。
 * 同时 search() 只读 this.options，使逐次调用传入的 maxObservationsPerEntity 被静默忽略。
 *
 * 本测试锁定四件事：
 * 1. 尾部追加的观察在 legacyGrep 路径可见（核心回归）
 * 2. legacyGrep 路径 honored 逐次调用的 maxObservationsPerEntity
 * 3. 混合检索路径同样能看到尾部观察
 * 4. 混合检索刻意保留零命中观察（相关性判断交给模型，不是 bug）
 */

import { createMCPClient } from '../mcp-client.js';
import path from 'path';
import { promises as fs } from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

function parseToolResult(result) {
    if (result && result.jsonContent) return result.jsonContent;
    if (result && result.structuredContent) return result.structuredContent;
    if (!result || !result.content) return null;
    const textContent = result.content.find(c => c.type === 'text');
    if (!textContent) return null;
    try { return JSON.parse(textContent.text); } catch { return textContent.text; }
}

const KEYWORD = '同质化';
const TAIL_OBS_ID = 11;   // 尾部观察：实体 A 的第 11 条（头部截断 5 条之外的命中项）
const HEX_OBS_IDS = [21, 22, 23, 24, 25, 26];  // 实体 B 的 6 条全命中观察

async function test() {
    const timestamp = Date.now();
    const memoryDir = path.join(__dirname, '.test_legacy_grep_' + timestamp);

    const lines = [];
    // 实体 A：前 10 条填充 + 第 11 条命中关键词
    const aObsIds = [];
    for (let i = 1; i <= 12; i++) aObsIds.push(i);
    lines.push(JSON.stringify({
        type: 'entity', name: '尾部观察实体', entityType: '回归测试',
        definition: '填充定义甲', definitionSource: null, observationIds: aObsIds
    }));
    for (let i = 1; i <= 12; i++) {
        const content = i === TAIL_OBS_ID
            ? KEYWORD + '：尾部追加的观察，位于插入顺序第 11 位'
            : '填充观察 ' + i;
        lines.push(JSON.stringify({
            type: 'observation', id: i, content,
            createdAt: { utc: '2026-01-01T00:00:00Z', timezone: 'Asia/Shanghai' }
        }));
    }
    // 实体 B：6 条观察全部命中关键词，用于验证每实体上限被 honored
    lines.push(JSON.stringify({
        type: 'entity', name: '头部观察实体', entityType: '回归测试',
        definition: '填充定义乙', definitionSource: null, observationIds: HEX_OBS_IDS
    }));
    for (const id of HEX_OBS_IDS) {
        lines.push(JSON.stringify({
            type: 'observation', id, content: KEYWORD + ' 命中样本 ' + id,
            createdAt: { utc: '2026-01-01T00:00:00Z', timezone: 'Asia/Shanghai' }
        }));
    }

    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(path.join(memoryDir, 'memory.jsonl'), lines.join('\n') + '\n');

    const client = createMCPClient({ MEMORY_DIR: memoryDir });

    console.log('\ud83e\uddea legacyGrep 观察可见性回归测试\n');
    console.log('测试时间: ' + new Date().toISOString());
    console.log('测试目录: ' + memoryDir);

    try {
        await client.start();

        // 1. 核心回归：legacyGrep 必须看得见尾部追加的观察
        const legacy = parseToolResult(await client.callTool('searchNode', {
            query: KEYWORD, legacyGrep: true
        }));
        const legacyIds = (legacy && legacy.observations || []).map(o => o.id);
        assert(!!legacy, 'legacyGrep 调用返回数据');
        assert(legacyIds.includes(TAIL_OBS_ID),
            'legacyGrep 可见尾部追加的观察 (#' + TAIL_OBS_ID + ')，实际: [' + legacyIds.join(',') + ']');

        // 2. 每实体上限必须 honored（此前被静默忽略，恒为构造期的 5）
        const capped = parseToolResult(await client.callTool('searchNode', {
            query: KEYWORD, legacyGrep: true, maxObservationsPerEntity: 2
        }));
        const cappedIds = (capped && capped.observations || []).map(o => o.id);
        const fromB = cappedIds.filter(id => HEX_OBS_IDS.includes(id));
        assert(fromB.length === 2,
            'legacyGrep 遵守 maxObservationsPerEntity=2，实体 B 贡献 2 条，实际: ' + fromB.length);
        assert(cappedIds.includes(TAIL_OBS_ID),
            'legacyGrep 收紧上限后仍可见尾部观察');

        // 3. 混合检索路径同样可见
        const hybrid = parseToolResult(await client.callTool('searchNode', {
            query: KEYWORD, legacyGrep: false, minScore: 0.1
        }));
        const hybridIds = (hybrid && hybrid.observations || []).map(o => o.id);
        assert(!!hybrid, '混合检索调用返回数据');
        assert(hybridIds.includes(TAIL_OBS_ID),
            '混合检索可见尾部追加的观察 (#' + TAIL_OBS_ID + ')，实际: [' + hybridIds.join(',') + ']');

        // 4. 混合检索对命中实体的观察采取「宁滥勿缺」策略：零命中观察也返回，
        //    相关性交由模型判断。这是刻意设计，不要当成回归去"修"。
        const fillers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12];
        const spilled = hybridIds.filter(id => fillers.includes(id));
        assert(spilled.length > 0,
            '混合检索按设计保留零命中观察作为上下文，相关性交由模型判断，实际: [' + hybridIds.join(',') + ']');

        console.log('\n');
    } catch (err) {
        console.error('\u274c 测试异常:', err.message);
        console.error(err.stack);
    } finally {
        await client.cleanupTestData();
        await client.stop();
        try { await fs.rm(memoryDir, { recursive: true, force: true }); } catch { /* ok */ }
    }

    console.log('='.repeat(60));
    console.log('\n总测试数: ' + testIndex);
    console.log('\u2705 通过: ' + passCount);
    console.log('\u274c 失败: ' + failCount);
    console.log('通过率: ' + (testIndex > 0 ? (passCount / testIndex * 100).toFixed(1) : 0) + '%\n');

    if (failCount > 0) process.exit(1);
}

test().catch(err => { console.error('Fatal error:', err); process.exit(1); });
