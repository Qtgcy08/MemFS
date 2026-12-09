#!/usr/bin/env node
/**
 * cli.js — 从命令行操作 MemFS
 *
 * 模型可以用它在 CLI 里直接读写知识库，不必每次都写一长串 MCP 参数：
 * 启动参数由 settings/memfs_args.jsonc 提供，本脚本读取后原样交给服务端。
 *
 * 用法：
 *   node scripts/cli.js <工具名> [--参数 值 ...] [--raw]
 *   node scripts/cli.js --list
 *   node scripts/cli.js --help
 *
 * 输出走 stdout（JSON），日志走 stderr，因此可以直接接管道：
 *   node scripts/cli.js searchNode --query "IOE" | jq '.entities[].name'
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

// 工具参数从服务端的 tools/list schema 读出来，不在这里硬编码。
// 服务端加参数、改类型，CLI 自动跟上，不会出现「文档说数组、实现收字符串」的漂移。

function schemaType(prop) {
    const t = prop && (prop.type || (Array.isArray(prop.type) ? prop.type[0] : null));
    if (t === 'array') return 'array';
    if (t === 'object') return 'object';
    if (t === 'number' || t === 'integer') return 'number';
    if (t === 'boolean') return 'boolean';
    return 'string';
}

// 把 schema 渲染成人类可读的参数表——模型不需要看 JSON Schema 原文
function typeText(prop) {
    if (!prop) return 'string';
    if (prop.const !== undefined) return JSON.stringify(prop.const);
    if (Array.isArray(prop.enum)) return prop.enum.map((x) => JSON.stringify(x)).join(' | ');
    const t = schemaType(prop);
    if (t === 'array' && prop.items) {
        if (prop.items.oneOf) return 'object[]';
        return typeText(prop.items) + '[]';
    }
    return t;
}

// 只压排版（换行与多余空白），一个字都不截——文本必须原样回传。
function oneLine(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function renderParams(schema, indent, required) {
    const lines = [];
    const props = (schema && schema.properties) || {};
    const req = required || (schema && schema.required) || [];
    for (const [k, v] of Object.entries(props)) {
        const mark = req.includes(k) ? ' (必填)' : '';
        const desc = v.description ? '  — ' + oneLine(v.description) : '';
        lines.push(indent + '--' + k + ' <' + typeText(v) + '>' + mark + desc);
        if (schemaType(v) === 'array' && v.items) {
            if (Array.isArray(v.items.oneOf)) {
                v.items.oneOf.forEach((alt, i) => {
                    lines.push(indent + '  变体 ' + (i + 1) + ':');
                    lines.push(...renderParams(alt, indent + '    ', alt.required || []));
                });
            } else if (v.items.type === 'object') {
                lines.push(indent + '  每个元素:');
                lines.push(...renderParams(v.items, indent + '    ', v.items.required || []));
            }
        }
    }
    return lines;
}

function renderTool(t) {
    const desc = t.description ? '  — ' + oneLine(t.description) : '';
    const lines = [t.name + desc];
    const params = renderParams(t.inputSchema, '  ');
    lines.push(...(params.length ? params : ['  （无参数）']));
    return lines.join('\n');
}

function coerce(value, prop) {
    switch (schemaType(prop)) {
        case 'array':
            if (value[0] === '[') {
                try { return JSON.parse(value); } catch { /* 当成单元素 */ }
            }
            return [value];
        case 'object':
            try { return JSON.parse(value); } catch { return value; }
        case 'number': {
            const n = Number(value);
            return Number.isNaN(n) ? value : n;
        }
        case 'boolean':
            return value === 'true';
        default:
            return value;
    }
}

/**
 * 把命令行参数转成工具参数，类型按 schema 推断：
 *   --query "IOE"           → { query: "IOE" }
 *   --names A --names B     → { names: ["A", "B"] }
 *   --observationIds 42     → { observationIds: [42] }
 *   --flag / --no-flag      → true / false
 *
 * 结构化参数请用 --json（文件或 stdin），不要在命令行上拼引号。
 */
function parseToolArgs(argv, props) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (!token.startsWith('--')) continue;

        const key = token.slice(2);
        if (key.startsWith('no-')) {
            args[key.slice(3)] = false;
            continue;
        }

        let value;
        if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i];
        if (value === undefined) {
            args[key] = true;
            continue;
        }

        const coerced = coerce(value, props[key]);
        if (key in args) {
            const prev = Array.isArray(args[key]) ? args[key] : [args[key]];
            args[key] = [...prev, ...(Array.isArray(coerced) ? coerced : [coerced])];
        } else {
            args[key] = coerced;
        }
    }
    return args;
}

/**
 * --json <file|@file|->：整个参数对象从文件或 stdin 读。
 * 命令行上不出现任何引号与转义——这是结构化参数的正路。
 */
async function readJsonArg(spec) {
    if (spec === '-') {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    const file = spec.startsWith('@') ? spec.slice(1) : spec;
    return JSON.parse(await fs.readFile(path.resolve(process.cwd(), file), 'utf8'));
}


// ---------------------------------------------------------------- 主流程

function usage() {
    const lines = [
        'cli.js — 从命令行操作 MemFS',
        '',
        '用法:',
        '  node scripts/cli.js <工具名> [--参数 值 ...] [--raw]',
        '  node scripts/cli.js <工具名> --json <file|@file|->',
        '  node scripts/cli.js --list [工具名]        (--list-json 给原始 JSON)',
        '  node scripts/cli.js --help',
        '',
        '示例:',
        '  node scripts/cli.js searchNode --query "IOE 理论"',
        '  node scripts/cli.js readNode --names "IOE理论" --names "劳动所得理论"',
        '  node scripts/cli.js searchNode --query "IOE" | jq -r ".entities[].name"',
        '  node scripts/cli.js addObservation --json payload.json',
        '  echo $PAYLOAD | node scripts/cli.js addObservation --json -',
        '',
        '参数说明:',
        '  --json <spec>  整个参数对象从文件/@文件/stdin 读，命令行上不出现引号',
        '  --pretty       默认输出为单行紧凑 JSON，加此项换回缩进',
        '  --raw          输出完整 MCP 响应（默认只输出工具结果）',
        '  --list [工具]   列出工具与参数（可读文本）；带工具名则只列该工具，描述不截断',
        '  --list-json     同一份内容的原始 JSON（带工具名则只给该工具）',
        '',
        '参数类型由服务端 tools/list schema 推断：数组、数字、布尔都会自动转换。',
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

    // howWork 的返回值就是 skill 根的 SKILL.md 原文。
    // 等价于读文件，所以本地直接给，不为它拉起一个服务端进程。
    const firstPositional = argvRest.find((a) => !a.startsWith('--'));
    if (firstPositional === 'howWork') {
        console.log(await fs.readFile(path.join(ROOT, 'SKILL.md'), 'utf8'));
        return;
    }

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
        // 工具清单与 schema 一次取回，供 --list / --help <tool> / 参数类型推断共用
        const tools = await client.listTools();
        const byName = new Map(tools.map((t) => [t.name, t]));

        // --list [工具]：全部或单个工具的用法。--list-json 给同一份内容的原始 JSON。
        // howWork 由 CLI 本地读 SKILL.md 提供，不走 MCP，故不列出。
        const listKey = argvRest.includes('--list-json') ? '--list-json'
            : argvRest.includes('--list') ? '--list' : null;
        if (listKey) {
            const listIdx = argvRest.indexOf(listKey);
            const next = argvRest[listIdx + 1];
            const want = next && !next.startsWith('--') ? next : null;
            const visible = tools.filter((t) => t.name !== 'howWork');
            const picked = want ? visible.filter((t) => t.name === want) : visible;
            if (want && !picked.length) {
                console.error('没有这个工具: ' + want);
                process.exit(2);
            }
            if (listKey === '--list-json') {
                console.log(JSON.stringify(want ? picked[0] : picked, null, 2));
            } else {
                console.log(picked.map(renderTool).join('\n\n'));
            }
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

        const rest = argvRest.slice(nameIndex + 1)
            .filter((a) => a !== '--raw' && a !== '--pretty');

        // --json <file|@file|-> 提供整个参数对象；其余 --key value 覆盖它。
        // 这样结构化参数不必出现在命令行上，转义问题从根上消失。
        const jsonIdx = rest.indexOf('--json');
        let toolArgs = {};
        if (jsonIdx !== -1) {
            const spec = rest[jsonIdx + 1];
            if (!spec || spec.startsWith('--')) {
                console.error('--json 需要一个文件路径、@路径 或 -（stdin）');
                process.exit(2);
            }
            toolArgs = await readJsonArg(spec);
            rest.splice(jsonIdx, 2);
        }

        const schema = (byName.get(actualName) || {}).inputSchema || {};
        toolArgs = { ...toolArgs, ...parseToolArgs(rest, schema.properties || {}) };

        const result = await client.callTool(actualName, toolArgs);

        // 服务端拒绝时（Zod 校验失败），JSON-RPC 这一层并不报错：
        // 错误文本落在 content 里，isError 为 true。若这里仍然退 0，
        // `||`、`&&` 和管道都会把一次失败读成成功——所以按 isError 定退出码。
        if (result && result.isError) process.exitCode = 1;

        if (raw) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            const text = result && result.content && result.content[0] && result.content[0].text;
            let data = null;
            if (typeof text === 'string') {
                try {
                    data = JSON.parse(text);
                } catch {
                    console.log(text);
                }
            } else {
                data = result;
            }
            if (data !== null) {
                // 默认单行输出：缩进在这里占了一半以上的体积，
                // 而模型读单行 JSON 不比读缩进 JSON 差。--pretty 换回缩进。
                // 字段一个不删：observationIds 是下一步 readObservation 的句柄，
                // _related 是搜索的边缘证据；它们都是路，不是噪声。
                const pretty = argvRest.includes('--pretty');
                console.log(JSON.stringify(data, null, pretty ? 2 : 0));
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