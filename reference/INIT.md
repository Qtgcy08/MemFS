# INIT — MemFS CLI 首次配置

> 什么时候读这份文档：**只有**当你第一次要用 `scripts/cli.js` 从命令行操作 MemFS 时。
> 通过 MCP 接入的话不需要读它——那条路径不需要这一步。
>
> 这是一次性配置说明，不属于每次操作都要读的规范，所以放在 `reference/` 而不是 `SKILL.md`。

---

## 一、CLI 是什么

`scripts/cli.js` 让模型（或人）在命令行里直接操作 MemFS，
它做的事只有三件：

1. 读 `settings/memfs_args.jsonc`，拿到服务端的启动参数——不必每次都手写一长串 MCP 启动参数；
2. 用这些参数拉起 `core/index.js`，走 MCP stdio；
3. 调用你指定的工具，把结果以 JSON 打到 stdout。

> 下面所有命令都以 **skill 根目录（`SKILL.md` 所在目录）为工作目录**。
> 如果你的 cwd 不在这里，先 `cd` 过去，或者把 `scripts/cli.js` 换成它的绝对路径——
> cli.js 自己是靠相对路径找 `settings/` 和 `core/` 的，读不到配置就会直接拒绝启动。

日志全部走 stderr，所以 stdout 干净到可以直接进管道：

```bash
node scripts/cli.js searchNode --query "IOE" | jq -r ".entities[].name"
node scripts/cli.js readNode --names "IOE理论" | jq ".observations[].content"
```

## 二、首次配置：创建 settings/memfs_args.jsonc

仓库里已经有一份样例（在 `settings/memfs_args.jsonc`）。**它必须存在**——不存在时 `cli.js` 会拒绝启动并提示你来读这份文档，而不是拿默认参数瞎跑一个连到错误记忆目录的服务端。

要改的是这几项：

| 字段 | 含义 | 默认建议 |
|:---|:---|:---|
| `entry` | 服务端入口，相对仓库根 | `core/index.js` |
| `args` | 传给服务端的命令行参数 | 见下 |
| `env` | 环境变量（服务端规则：args > env） | `{}` |
| `mode` | `stdio` / `sse` / `http` / `both` | `stdio` |
| `port` | 非 stdio 模式的端口 | `3100` |
| `token` | 非 stdio 模式的访问令牌 | `null` |

### args 里最常改的三项

```jsonc
"args": [
    "--memory-dir", "G:/AI/memory/memfs",   // 记忆目录：jsonl 与 git 仓库都在这里
    "--git-autocommit",                      // 每次写入自动提交到 memory 仓库
    "--duplicates"                           // 启用 analyzeDuplicates 工具
]
```

- `--memory-dir`：**最要紧的一项**。写错就会往另一个知识库里写数据。指向一个目录，服务端在里面读
  `memory.jsonl` 并维护一个 git 仓库。
- `--git-autocommit`：等价于环境变量 `GITAUTOCOMMIT=true`。开了之后每次写入都会产生一次 git 提交。
- `--duplicates`：只有它存在，`analyzeDuplicates` 工具才会被注册。

`--autogc <N>` 是可选项，控制每 N 次 autoCommit 检查一次 `git gc --auto`。
注意提交次数和 git 的松散对象数不是一个量纲，细节见 `reference/REPO_MAINTENANCE.md`。

### 这个文件支持 JSONC

可以有 `//` 注释、也可以有尾逗号——标准 JSON 不允许，但这里可以，因为 `cli.js` 自己解析。
写错了它会报「解析失败」并指出位置，不会静默用半截配置。

## 三、命令怎么写

```bash
node scripts/cli.js <工具名> [--参数 值 ...] [--raw]
node scripts/cli.js --list            # 工具与参数（可读文本，描述截断）
node scripts/cli.js --list-json       # 同一份清单的原始 JSON
node scripts/cli.js --help            # CLI 自身的 flag
node scripts/cli.js --list X          # 单个工具的参数说明（文本，描述不截断）
node scripts/cli.js --list-json X     # 该工具的原始 JSON
```

**文本版是默认**：模型日常不需要读 schema，`--list` 直接给「参数名 / 类型 / 是否必填 / 一句话说明」。只有真要写解析器或排查 schema 时才用 `--list-json`。

## 结构化参数怎么传

数组、对象这类参数**不要在命令行上拼引号**——那是转义错误的唯一来源。用 `--json`：

```bash
# 从文件
node scripts/cli.js createEntity --json payload.json

# 从 stdin（适合管道后处理）
cat payload.json | node scripts/cli.js addObservation --json -
```

`payload.json` 就是工具参数的完整 JSON 对象，与服务端 schema 一一对应：

```json
{ "entities": [{ "name": "X", "entityType": "/分类/", "definition": "…" }] }
```

标量参数仍可用 `--key value`，类型按服务端 `tools/list` 的 schema 自动转换：
`--limit 5` 转数字、`--time` 转布尔、`--names A --names B` 转数组。

要看某个工具收什么参数，直接问服务端：

```bash
node scripts/cli.js --list                      # 全部工具的入参（文本）
node scripts/cli.js --list addObservation       # 单个工具的参数说明（文本）
```

参数到工具参数的映射规则：

| 命令行 | 工具参数 |
|:---|:---|
| `--query "IOE"` | `query: "IOE"` |
| `--names A --names B` | `names: ["A", "B"]` |
| `--limit 5` | `limit: 5`（数字自动转） |
| `--flag` | `flag: true` |
| `--no-flag` | `flag: false` |

**数组与对象类型的参数要写成 JSON 字符串**——工具的 schema 要求数组，而命令行只能传字符串：

```bash
node scripts/cli.js createEntity --entities '[{"name":"新概念","entityType":"/工具/","definition":"…"}]'
node scripts/cli.js addObservation --observations '[{"mode":"create","entityName":"新概念","contents":["第一条观察"]}]'
```

`addObservation` 的每一项都必须带 `mode`（`create` 或 `link`），这是必填的判别式，不会从其他字段推断——
写错了服务端会直接拒绝并告诉你缺哪个字段。

## 四、几条实际注意

**每次调用都会起一个新服务端进程。** 进程读完就退出，代价是一次启动（约 1 秒）。
连续查很多次时，把结果攒到一次调用里（`readNode` 可以一次传多个 `--names`）比连开十个进程快。

**输出默认是工具结果本身。** 加 `--raw` 可以拿到完整的 MCP 响应（含 `isError` 标记等），排查问题时用。

**CLI 与 MCP 工具是同一套服务端。** 两边看到的是同一个记忆目录、同一个 git 仓库、同一份索引。
在一个地方写的，另一个地方立刻能搜到。

**写操作前先读 `SKILL.md`。** CLI 不会替你遵守观察的写法规范；那部分规范在 SKILL.md 里，
在 CLI 里写 observation 同样适用。

## 五、故障排查

| 现象 | 原因 | 怎么办 |
|:---|:---|:---|
| 退出码 2，提示找不到配置文件 | `settings/memfs_args.jsonc` 不存在 | 按第二节创建它 |
| 退出码 1，提示解析失败 | JSONC 语法错误（多半是尾逗号位置或引号没闭合） | 看报错指出的位置 |
| 退出码 1，服务端启动失败 | `entry` 路径不对，或 `args` 里的参数不被识别 | 检查路径；`node core/index.js --help` 试试 |
| 搜不到刚写的东西 | `--memory-dir` 指向了另一个目录 | 核对配置里的路径 |
| 管道里拿到空 | 结果本身为空 | 日志走 stderr 不污染 stdout；先不加管道直接看输出 |

更多服务端参数见 `core/AGENTS.md` 的「CLI Args」一节。