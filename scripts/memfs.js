#!/usr/bin/env node
/**
 * memfs.js — 从命令行操作 MemFS
 *
 * 模型可以用它在 CLI 里直接读写知识库，不必每次都写一长串 MCP 参数：
 * 启动参数由 settings/memfs_args.jsonc 提供，本脚本读取后原样交给服务端。
 *
 * 用法：
 *   node scripts/memfs.js <工具名> [--参数 值 ...] [--raw]
 *   node scripts/memfs.js --list
 *   node scripts/memfs.js --help
 *
 * 输出走 stdout（JSON），日志走 stderr，因此可以直接接管道：
 *   node scripts/memfs.js searchNode --query "IOE" | jq '.entities[].name'
 *
 * 首次使用请先读 reference/INIT.md。
 */

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'settings', 'memfs_args.jsonc');

// ---------------------------------------------------------------- JSONC 解析

/**
 * 去掉 JSONC 的注释与尾逗号，再交给 JSON.parse。
 * 注释处理是字符串感知的：引号里的 // 与 /* 不算注释。
 */
function parseJsonc(text) {
    let out = '';
    let inString = false;
    let inLine = false;
    let inBlock = false;
    let quote = '';

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];

        if (inLine) {
            if (ch === '\n') { inLine = false; out += ch; }
            continue;
        }
        if (inBlock) {
            if (ch === '*' && next === '/') { inBlock = false; i++; }
            continue;
        }
        if (inString) {
            out += ch;
            if (ch === '\\' && quote === '"') { out += next; i++; continue; }
            if (ch === quote) inString = false;
            continue;
        }
        if (ch === '"' || ch === "'") {
            inString = true;
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') { inLine = true; i++; continue; }
        if (ch === '/' && next === '*') { inBlock = true; i++; continue; }
        out += ch;
    }

    // 去掉对象/数组结尾处多余的逗号
    out = out.replace(/,(\s*[}\]])/g, '$1');

    return JSON.parse(out);
}

// ---------------------------------------------------------------- 配置加载

async function loadConfig(configPath = CONFIG_PATH) {
    let text;
    try {
        text = await fs.readFile(configPath, 'utf-8');
    } catch {
        return null;
    }
    try {
        return parseJsonc(text);
    } catch (err) {
        throw new Error('memfs_args.jsonc 解析失败：' + err.message);
    }
}

// ---------------------------------------------------------------- MCP 客户端

/**
 * 直接 spawn 服务端并走 JSON-RPC over stdio。
 * 不依赖 SDK 客户端，方便在管道里用。
 */
class MemfsClient {
    constructor(entry, args, env, cwd) {
        this.entry = entry;
        this.args = args;
        this.env = env;
        this.cwd = cwd;
        this.pending = new Map();
        this.nextId = 1;
        this.buffer = '';
        this.stderrText = '';
    }

    async start() {
        this.proc = spawn(process.execPath, [this.entry, ...this.args], {
            cwd: this.cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, ...this.env }
        });

        this.proc.stdout.on('data', (chunk) => {
            this.buffer += chunk.toString();
            const lines = this.buffer.split('\n');
            this.buffer = lines.pop();
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('{')) continue;
                let msg;
                try { msg = JSON.parse(trimmed); } catch { continue; }
                if (msg.id && this.pending.has(msg.id)) {
                    const { resolve, reject } = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                    else resolve(msg.result);
                }
            }
        });

        this.proc.stderr.on('data', (chunk) => {
            this.stderrText += chunk.toString();
        });

        this.proc.on('error', (err) => {
            for (const { reject } of this.pending.values()) reject(err);
            this.pending.clear();
        });

        // 服务端启动是异步的：等它回 initialize 响应
        await this.request('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'memfs-cli', version: '1.0.0' }
        });
        this.notify('notifications/initialized', {});
        return this;
    }

    request(method, params) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('请求超时：' + method));
            }, 30000);
            this.pending.set(id, {
                resolve: (r) => { clearTimeout(timer); resolve(r); },
                reject: (e) => { clearTimeout(timer); reject(e); }
            });
            this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
    }

    notify(method, params) {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }

    async callTool(name, args) {
        return this.request('tools/call', { name, arguments: args });
    }

    async listTools() {
        const result = await this.request('tools/list', {});
        return result.tools || [];
    }

    async stop() {
        if (this.proc) {
            this.proc.kill();
            await new Promise((r) => setTimeout(r, 150));
        }
    }
}

// ---------------------------------------------------------------- 参数解析

/**
 * 把命令行参数转成工具参数。
 *   --query "IOE"        → { query: "IOE" }
 *   --names A --names B  → { names: ["A", "B"] }
 *   --limit 5            → { limit: 5 }
 *   --flag               → { flag: true }
 *   --no-flag            → { flag: false }
 */
function parseToolArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith('--')) continue;

        let key = token.slice(2);
        let value;

        if (key.startsWith('no-')) {
            args[key.slice(3)] = false;
            continue;
        }
        if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
            value = argv[++i];
        }

        if (value === undefined) {
            args[key] = true;
        } else if (value === 'true' || value === 'false') {
            args[key] = value === 'true';
        } else if (value !== '' && !Number.isNaN(Number(value))) {
            args[key] = Number(value);
        } else if (value[0] === '[' || value[0] === '{') {
            // 数组/对象类型的参数在命令行上只能传字符串，这里把它解析回去。
            // 解析失败就原样保留，让服务端的 schema 报错指出问题。
            try {
                args[key] = JSON.parse(value);
            } catch {
                args[key] = value;
            }
        } else {
            // 重复出现的键聚成数组
            if (key in args) {
                args[key] = Array.isArray(args[key]) ? [...args[key], value] : [args[key], value];
            } else {
                args[key] = value;
            }
        }
    }
    // schema 要求数组的参数，只给一个值时也要包成数组
    for (const key of ARRAY_PARAMS) {
        if (key in args && !Array.isArray(args[key])) {
            args[key] = [args[key]];
        }
    }

    return args;
}

// 这些参数在工具 schema 里是数组
const ARRAY_PARAMS = new Set([
    'names',
    'entityNames',
    'observationIds',
    'entities',
    'observations',
    'relations'
]);

// 常用工具的参数提示，让 --list 输出自带用法
const TOOL_HINTS = {
    searchNode: { query: '必填。检索关键词' },
    readNode: { names: '必填。实体名，重复传多个', time: '是否带时间戳' },
    createEntity: { entities: '必填。JSON 数组字符串' },
    addObservation: { observations: '必填。JSON 数组字符串' },
    createRelation: { relations: '必填。JSON 数组字符串' },
    updateNode: { entityName: '必填。实体名', name: '新名称', definition: '新定义' },
    updateObservation: { observationId: '必填。数字', newContent: '必填。新内容' },
    deleteEntity: { entityNames: '必填。JSON 数组字符串' },
    deleteRelation: { relations: '必填。JSON 数组字符串' },
    listNode: { tree: '是否按类型树返回' },
    getConsole: { logs: '显示最近多少条 git 提交', easterEgg: '彩蛋' },
    howWork: {},
    listGraph: { time: '是否带时间戳' }
};

// ---------------------------------------------------------------- 主流程

function usage() {
    const lines = [
        'memfs.js — 从命令行操作 MemFS',
        '',
        '用法:',
        '  node scripts/memfs.js <工具名> [--参数 值 ...] [--raw]',
        '  node scripts/memfs.js --list',
        '  node scripts/memfs.js --help',
        '  node scripts/memfs.js --config <path> <工具名> ...',
        '',
        '示例:',
        '  node scripts/memfs.js searchNode --query "IOE 理论"',
        '  node scripts/memfs.js readNode --names "IOE理论" --names "劳动所得理论"',
        '  node scripts/memfs.js searchNode --query "IOE" | jq -r ".entities[].name"',
        '',
        '参数说明:',
        '  --raw   输出完整 MCP 响应（默认只输出工具结果）',
        '',
        '启动参数来自 settings/memfs_args.jsonc；首次使用请读 reference/INIT.md。'
    ];
    console.log(lines.join('\n'));
}

async function main() {
    const argv = process.argv.slice(2);

    // --config <path> 可以换一份配置文件（测试或多套记忆目录时有用）。
    // 它及其取值不是工具参数，必须先从 argv 里摘掉，
    // 否则配置文件路径会被当成第一个位置参数（工具名）。
    const configIdx = argv.indexOf('--config');
    const configPath = configIdx >= 0 && argv[configIdx + 1]
        ? path.resolve(process.cwd(), argv[configIdx + 1])
        : CONFIG_PATH;
    const argvRest = configIdx >= 0
        ? [...argv.slice(0, configIdx), ...argv.slice(configIdx + 2)]
        : argv;

    const config = await loadConfig(configPath);

    if (argvRest.length === 0 || argvRest.includes('--help') || argvRest.includes('-h')) {
        usage();
        return;
    }

    if (!config) {
        console.error([
            '找不到 settings/memfs_args.jsonc，无法确定 MCP 服务端的启动参数。',
            '',
            '请先读 reference/INIT.md，按里面的说明创建这个文件——',
            '它决定服务端用哪个记忆目录、是否开启 git 自动提交等。',
            '',
            '预期位置: ' + configPath
        ].join('\n'));
        process.exit(2);
    }

    const entry = path.resolve(ROOT, config.entry || 'core/index.js');
    const serverArgs = [...(config.args || [])];
    const serverEnv = { ...(config.env || {}) };

    // --memory-dir 用相对路径时，服务端会按 HOME 解析（不是按仓库根）。
    // 这里先把它转成绝对路径，让配置的相对路径以仓库根为基准——
    // 否则同一份配置换个 cwd 就会指向另一个记忆目录。
    const memIdx = serverArgs.indexOf('--memory-dir');
    if (memIdx !== -1 && serverArgs[memIdx + 1]) {
        const raw = serverArgs[memIdx + 1];
        if (!path.isAbsolute(raw)) {
            serverArgs[memIdx + 1] = path.resolve(ROOT, raw);
        }
    }

    // 传输方式：stdio 是 CLI 的默认；其他模式需要额外参数
    if (config.mode && config.mode !== 'stdio') {
        serverArgs.push('--mode', config.mode);
        if (config.port) serverArgs.push('--port', String(config.port));
        if (config.token) serverArgs.push('--token', String(config.token));
    }

    const client = new MemfsClient(entry, serverArgs, serverEnv, ROOT);

    try {
        await client.start();
    } catch (err) {
        console.error('服务端启动失败: ' + err.message);
        if (client.stderrText) console.error(client.stderrText.trim());
        process.exit(1);
    }

    try {
        if (argvRest.includes('--list')) {
            const tools = await client.listTools();
            const view = tools.map((t) => ({
                name: t.name,
                title: t.title,
                description: t.description,
                hints: TOOL_HINTS[t.name] || null
            }));
            console.log(JSON.stringify(view, null, 2));
            return;
        }

        const raw = argvRest.includes('--raw');

        // 工具名是第一个位置参数，其余参数都按 --key value 解析
        const nameIndex = argvRest.findIndex((a) => !a.startsWith('--'));
        const actualName = nameIndex >= 0 ? argvRest[nameIndex] : null;
        if (!actualName) {
            console.error('缺少工具名。用 --list 看可用工具。');
            process.exit(2);
        }

        const rest = argvRest.slice(nameIndex + 1).filter((a) => a !== '--raw');
        const toolArgs = parseToolArgs(rest);

        const result = await client.callTool(actualName, toolArgs);

        if (raw) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            const text = result && result.content && result.content[0] && result.content[0].text;
            if (typeof text === 'string') {
                try {
                    console.log(JSON.stringify(JSON.parse(text), null, 2));
                } catch {
                    console.log(text);
                }
            } else {
                console.log(JSON.stringify(result, null, 2));
            }
        }
    } catch (err) {
        console.error('调用失败: ' + err.message);
        process.exit(1);
    } finally {
        await client.stop();
    }
}

main();