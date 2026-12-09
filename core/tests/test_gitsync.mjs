/**
 * Git Sync 功能测试
 *
 * 早期版本调用过一个从未注册的 `gitSyncStatus` 工具，因此这个文件测的是空气：
 * 每次调用都返回 "Tool gitSyncStatus not found"，六个场景全部失败。
 *
 * 现在改为测**真实可观测的行为**——GITAUTOCOMMIT 的取值如何决定
 * memory 目录里是否建立 git 仓库、写入是否产生提交。这才是 gitSync 的实际契约。
 */

import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// GITAUTOCOMMIT 的合法取值与预期是否启用 git 同步
const scenarios = [
    { name: '未设置', env: {}, expected: false },
    { name: 'false', env: { GITAUTOCOMMIT: 'false' }, expected: false },
    { name: 'true', env: { GITAUTOCOMMIT: 'true' }, expected: true },
    { name: '1', env: { GITAUTOCOMMIT: '1' }, expected: true },
    { name: 'yes', env: { GITAUTOCOMMIT: 'yes' }, expected: true },
    { name: 'YES（大写）', env: { GITAUTOCOMMIT: 'YES' }, expected: true }
];

let passed = 0;
let failed = 0;

function report(ok, label, detail = '') {
    if (ok) {
        passed++;
        console.log('✅ ' + label);
    } else {
        failed++;
        console.log('❌ ' + label + (detail ? ' — ' + detail : ''));
    }
}

/**
 * 启动一个服务端实例，让它在指定 memory 目录上运行，
 * 写入一个实体，然后观察该目录是否成为 git 仓库、是否产生提交。
 */
async function runScenario(scenario) {
    // 用仓库内的临时目录，而不是系统 temp：后者在受限环境里可能不可写
    const memDir = path.join(__dirname, '.test_gitsync_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
    await fs.mkdir(memDir, { recursive: true });

    const serverEnv = {
        ...process.env,
        MEMORY_DIR: memDir,
        ...scenario.env
    };

    const server = spawn('node', [path.join(__dirname, '..', 'index.js')], {
        cwd: __dirname,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: serverEnv
    });

    let buffer = '';
    const pending = new Map();
    let nextId = 1;

    server.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            if (!line.trim().startsWith('{')) continue;
            try {
                const msg = JSON.parse(line);
                if (msg.id && pending.has(msg.id)) {
                    pending.get(msg.id)(msg);
                    pending.delete(msg.id);
                }
            } catch {
                // 非 JSON 行，忽略
            }
        }
    });

    const send = (method, params) => new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('请求超时: ' + method));
        }, 10000);
        pending.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
        });
        server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    try {
        // 等服务端就绪
        await new Promise((resolve) => setTimeout(resolve, 1200));

        // 写入一个实体，触发 saveGraph -> autoCommit
        await send('tools/call', {
            name: 'createEntity',
            arguments: {
                entities: [{
                    name: 'gitSync测试实体-' + Date.now(),
                    entityType: '/测试/GitSync/',
                    definition: '用于验证 GITAUTOCOMMIT 是否真的建立了 git 同步',
                    observations: []
                }]
            }
        });

        await new Promise((resolve) => setTimeout(resolve, 800));

        const gitDir = path.join(memDir, '.git');
        const isRepo = await fs.stat(gitDir).then(s => s.isDirectory()).catch(() => false);

        // 统计提交数
        let commitCount = 0;
        if (isRepo) {
            const { execFileSync } = await import('child_process');
            try {
                const out = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
                    cwd: memDir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe']
                });
                commitCount = parseInt(out.trim(), 10) || 0;
            } catch {
                commitCount = 0;
            }
        }

        if (scenario.expected) {
            report(isRepo, 'GITAUTOCOMMIT=' + scenario.name + ' → 建立 git 仓库', '未建立 .git');
            report(commitCount > 0, 'GITAUTOCOMMIT=' + scenario.name + ' → 写入产生提交', '提交数 ' + commitCount);
        } else {
            report(!isRepo, 'GITAUTOCOMMIT=' + scenario.name + ' → 不建立 git 仓库', '不该有 .git');
        }
    } finally {
        server.kill();
        await new Promise((resolve) => setTimeout(resolve, 200));
        await fs.rm(memDir, { recursive: true, force: true });
    }
}

async function main() {
    console.log('🧪 Git Sync 功能测试（观测真实行为：仓库建立与提交产生）');
    console.log('='.repeat(60));

    // git 是否可用
    const { execFileSync } = await import('child_process');
    try {
        const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim();
        console.log('✅ Git 已安装: ' + version);
    } catch {
        console.log('❌ Git 未安装，跳过全部场景');
        console.log('\n总测试数: 0 | 通过: 0 | 失败: 0');
        return;
    }

    for (const scenario of scenarios) {
        console.log('\n' + '='.repeat(60));
        console.log(scenario.name);
        console.log('='.repeat(60));
        await runScenario(scenario);
    }

    console.log('\n============================================================');
    console.log('测试结果');
    console.log('============================================================');
    console.log('总测试数: ' + (passed + failed));
    console.log('✅ 通过: ' + passed);
    console.log('❌ 失败: ' + failed);
    console.log('通过率: ' + ((passed / (passed + failed)) * 100).toFixed(1) + '%');
}

main().catch((err) => {
    console.error('测试异常:', err.message);
    process.exit(1);
});