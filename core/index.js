#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express from 'express';
import { z } from "zod";
import { promises as fs, existsSync, readFileSync, rmdirSync, unlinkSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { homedir, hostname, userInfo } from 'os';
import { execSync, execFileSync, execFile } from 'child_process';
import { createRequire } from 'module';
import { randomUUID } from 'node:crypto';
const require = createRequire(import.meta.url);
// package.json lives at the skill root, one level above core/
const { version: VERSION } = require('../package.json');

// Import search modules
import { SearchIntegrator } from './src/tfidf/searchIntegrator.js';

// Lazily loaded SKILL.md content for howWork tool
let SKILL_CONTENT = null;
async function getSkillContent() {
    if (SKILL_CONTENT !== null) return SKILL_CONTENT;
    const selfPath = fileURLToPath(import.meta.url);
    // SKILL.md lives at the skill root, one level above core/ where this file sits.
    const skillPath = path.join(path.dirname(selfPath), '..', 'SKILL.md');
    try {
        SKILL_CONTENT = await fs.readFile(skillPath, 'utf-8');
    } catch {
        SKILL_CONTENT = 'MemFS 知识图谱管理系统。使用 searchNode 搜索知识，readNode 读取详情。';
    }
    return SKILL_CONTENT;
}

/**
 * Zod preprocessor helper: accepts both native arrays and JSON-string-encoded arrays.
 * Fixes a serialization gap where AstrBot's tool call framework sometimes passes
 * array parameters as JSON strings instead of parsed objects.
 * @param {z.ZodSchema} schema - The Zod schema to wrap (e.g., z.array(...))
 * @returns {z.ZodEffects}
 */
function withArrayFallback(schema) {
    return z.preprocess(
        (val) => {
            if (typeof val !== 'string') return val;
            // 递归 JSON.parse：框架层可能双重编码，parse 一次得到的还是 string
            let parsed = val;
            while (typeof parsed === 'string') {
                try {
                    parsed = JSON.parse(parsed);
                } catch (_) {
                    // 不是合法 JSON，返回原始值让 Zod 自己报错
                    return parsed;
                }
            }
            return parsed;
        },
        schema
    );
}

// Get user home directory with fallback
function getHomeDir() {
    const home = homedir();
    // If homedir returns root or empty, try environment variables
    if (!home || home === '/' || home.endsWith(':\\')) {
        return process.env.USERPROFILE || 
               process.env.HOME || 
               process.env.HOMEPATH ||
               path.join(process.env.HOMEDRIVE || 'C:', '\\Users', process.env.USERNAME || 'User');
    }
    return home;
}

// Define memory file path - store in user home directory under .memory folder
const userMemoryDir = path.join(getHomeDir(), '.memory');
export const defaultMemoryPath = path.join(userMemoryDir, 'memory.jsonl');

// Handle backward compatibility: migrate memory.json to memory.jsonl if needed
export async function ensureMemoryFilePath() {
    // Check for custom directory via MEMORY_DIR environment variable
    if (process.env.MEMORY_DIR) {
        const customDir = path.isAbsolute(process.env.MEMORY_DIR)
            ? process.env.MEMORY_DIR
            : path.join(getHomeDir(), process.env.MEMORY_DIR);
        return path.join(customDir, 'memory.jsonl');
    }
    // No custom path set, check for backward compatibility migration
    const oldMemoryPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory.json');
    const newMemoryPath = defaultMemoryPath;
    try {
        // Check if old file exists and new file doesn't
        await fs.access(oldMemoryPath);
        try {
            await fs.access(newMemoryPath);
            // Both files exist, use new one (no migration needed)
            return newMemoryPath;
        }
        catch {
            // Old file exists, new file doesn't - migrate
            console.error('DETECTED: Found legacy memory.json file, migrating to memory.jsonl for JSONL format compatibility');
            await fs.rename(oldMemoryPath, newMemoryPath);
            console.error('COMPLETED: Successfully migrated memory.json to memory.jsonl');
            return newMemoryPath;
        }
    }
    catch {
        // Old file doesn't exist, use new path
        return newMemoryPath;
    }
}

// Git Sync 功能 - 自动提交记忆文件到 git
// Git Sync feature - auto-commit memory file to git

// execFile throws synchronously when the spawn itself fails (git missing,
// sandbox denies pipes); route that into the callback so callers can recover.
function execFileSafe(file, args, options, callback) {
    try {
        execFile(file, args, options, callback);
    } catch (err) {
        callback(err);
    }
}

// Read the loose-object count from `git count-objects -v`; null when absent.
function countLooseObjects(cwd, callback) {
    execFileSafe('git', ['count-objects', '-v'], { cwd }, (err, stdout) => {
        if (err) return callback(err);
        const match = /^count:\s*(\d+)/m.exec(stdout || '');
        callback(null, match ? Number(match[1]) : null);
    });
}

const gitSync = {
    enabled: false,
    initialized: false,
    memoryDir: null,
    gcThreshold: 0,
    gcCounter: 0,
    gcRunning: false,
    
    // Check if git sync is enabled
    isEnabled() {
        if (this.enabled) return true;
        const gitsync = process.env.GITAUTOCOMMIT;
        this.enabled = (gitsync === 'true' || gitsync === '1' || gitsync?.toLowerCase() === 'yes');
        return this.enabled;
    },
    
    // Log to console buffer (for getConsole tool)
    // Note: console.error is globally overridden to also push to consoleBuffer,
    // so we don't need to push here - just call console.error.
    log(level, message) {
        console.error(`[Git] ${message}`);
    },
    
    // Execute git command
    execGit(args, cwd) {
        try {
            // Use execFileSync instead of execSync to properly handle arguments with spaces
            // execSync with string concatenation fails on Windows when args contain spaces
            const result = execFileSync('git', args, { 
                cwd, 
                encoding: 'utf8',
                stdio: ['pipe', 'pipe', 'pipe']
            });
            return { success: true, output: result || '' };
        } catch (error) {
            // execFileSync throws on non-zero exit, capture full error info
            const exitCode = error.status !== undefined ? error.status : 'unknown';
            const stderr = error.stderr ? error.stderr.toString() : '';
            const message = error.message || 'Unknown error';
            return { 
                success: false, 
                error: `[exit:${exitCode}] ${message}${stderr ? ' stderr: ' + stderr : ''}`,
                exitCode,
                stderr
            };
        }
    },
    
    // Run git gc --auto asynchronously (fire-and-forget)
    // gc --auto exits 0 even when it decides nothing needs packing, so compare
    // the loose-object count before and after instead of trusting the exit code.
    runGc() {
        if (this.gcThreshold <= 0) return;
        this.gcCounter++;
        if (this.gcCounter < this.gcThreshold) return;
        if (this.gcRunning) return;
        this.gcCounter = 0;
        this.gcRunning = true;
        const done = () => { this.gcRunning = false; };
        countLooseObjects(this.memoryDir, (beforeErr, before) => {
            if (beforeErr) {
                this.log('warn', `gc --auto aborted: count-objects failed: ${beforeErr.message}`);
                done();
                return;
            }
            // gc.autoDetach=false keeps the child alive until the pack finishes,
            // so the second count is not racing a detached background gc.
            // -c gc.auto=1000 pins the threshold in the call, so it travels with
            // the code instead of depending on each memory repo's local config
            // (the git default is 6700, which would outlast ~2233 commits).
            execFileSafe('git',
                ['-c', 'gc.autoDetach=false', '-c', 'gc.auto=1000', 'gc', '--auto'],
                { cwd: this.memoryDir }, (gcErr) => {
                    if (gcErr) {
                        this.log('warn', `gc --auto failed: ${gcErr.message}`);
                        done();
                        return;
                    }
                    countLooseObjects(this.memoryDir, (afterErr, after) => {
                        if (afterErr) {
                            this.log('warn',
                                `gc --auto ran, count-objects failed: ${afterErr.message}`);
                        } else {
                            this.log('info',
                                `gc --auto checked: loose objects ${before ?? '?'} -> ${after ?? '?'}`);
                        }
                        done();
                    });
                });
        });
    },

    // Check if git is installed
    async isGitInstalled() {
        const result = await this.execGit(['--version']);
        return result.success;
    },
    
    // Check if directory is a git repo (not just inside one)
    async isGitRepo(dir) {
        // Check if .git exists specifically in this directory
        const gitDir = path.join(dir, '.git');
        try {
            const stat = await fs.stat(gitDir);
            return stat.isDirectory();
        } catch {
            // .git doesn't exist in this directory
            return false;
        }
    },
    
    // Initialize git repo in memory directory
    async initRepo(dir) {
        if (this.initialized) return true;
        
        this.memoryDir = dir;
        
        // Check if git is installed
        if (!await this.isGitInstalled()) {
            this.log('warn', 'Git not installed, git sync disabled');
            return false;
        }
        
        // Check if already a git repo
        if (await this.isGitRepo(dir)) {
            this.log('info', 'Git repo already exists at ' + dir);
        } else {
            // Initialize new git repo
            const result = await this.execGit(['init'], dir);
            if (!result.success) {
                this.log('error', 'Failed to initialize git repo: ' + result.error);
                return false;
            }
            this.log('info', 'Initialized new git repo at ' + dir);
        }
        
        // Configure user (required for commits) - always set even if repo already exists
        // Format: author:"memfs-(version)", email:"username-memfs@hostname"
        const username = userInfo().username;
        const hostnameStr = hostname();
        await this.execGit(['config', 'user.email', `${username}-memfs@${hostnameStr}`], dir);
        await this.execGit(['config', 'user.name', `memfs-${VERSION}`], dir);
        
        this.initialized = true;
        return true;
    },
    
    // Auto-commit memory file changes
    async autoCommit(memoryFilePath, operationContext = null) {
        try {
            console.error('[Git] autoCommit called, enabled:', this.enabled, 'initialized:', this.initialized);
            if (!this.isEnabled()) return;
            if (!this.initialized) return;
            
            const dir = this.memoryDir;
            const fileName = path.basename(memoryFilePath);
            
            // Check if file exists
            try {
                await fs.access(memoryFilePath);
            } catch {
                console.error('[Git] File does not exist yet');
                return; // File doesn't exist yet
            }
            
            // git add
            const addResult = this.execGit(['add', fileName], dir);
            console.error('[Git] git add result:', addResult.success, addResult.output || addResult.error);
            if (!addResult.success) {
                this.log('warn', 'Failed to git add: ' + addResult.error);
                return;
            }
            
            // Check if there are changes to commit
            const statusResult = this.execGit(['status', '--porcelain'], dir);
            console.error('[Git] git status result:', statusResult.success, 'output:', statusResult.output);
            if (!statusResult.success || !statusResult.output.trim()) {
                console.error('[Git] No changes to commit');
                return; // No changes to commit
            }
            
            // git commit with timestamp and operation context
            // Format: auto-commit:[operationContext] at [utc:YYYY-MM-DDTHH:mm:ss.SSSZ] [tz:Asia/Shanghai]
            const timestamp = new Date().toISOString(); // ISO 8601 UTC format
            const tz = getSystemTimezone();
            const opInfo = operationContext ? `${operationContext}` : '';
            const commitMsg = `auto-commit:[${opInfo}] at [utc:${timestamp}] [tz:${tz}]`;
            
            const commitResult = this.execGit(['commit', '-m', commitMsg], dir);
            if (commitResult.success) {
                this.log('info', `Auto-committed: ${commitMsg}`);
                this.runGc();
            } else {
                this.log('warn', 'Failed to commit: ' + commitResult.error);
            }
        } catch (e) {
            console.error('[Git] autoCommit exception:', e.message, e.stack);
        }
    }
};

// Initialize memory file path (will be set during startup)
// Helper function to format observations - conditionally include createdAt
// Handles multiple timestamp formats:
// - UTC ISO: "2026-02-08T08:18:30.317Z" -> returns as-is
// - Local+offset: "2026-02-09 07:14:05+0800" -> returns as-is
// - New format: {utc, timezone} -> converts to local time with IANA timezone
function formatObservations(observations, includeTime = false) {
    return observations.map(o => {
        if (!includeTime) return { id: o.id, content: o.content };
        let createdAt = null, updatedAt = null;
        if (o.createdAt && typeof o.createdAt === 'object' && o.createdAt.utc) {
            createdAt = formatWithTimezone(o.createdAt.utc, o.createdAt.timezone);
        } else if (o.createdAt && typeof o.createdAt === 'string') {
            createdAt = o.createdAt;
        }
        if (o.updatedAt && typeof o.updatedAt === 'object' && o.updatedAt.utc) {
            updatedAt = formatWithTimezone(o.updatedAt.utc, o.updatedAt.timezone);
        } else if (o.updatedAt && typeof o.updatedAt === 'string') {
            updatedAt = o.updatedAt;
        }
        const result = { id: o.id, content: o.content, createdAt };
        if (updatedAt !== null) result.updatedAt = updatedAt;
        return result;
    });
}

// Get the system timezone (IANA identifier)
// Returns: "Asia/Shanghai", "Asia/Hong_Kong", "Europe/London", etc.
function getSystemTimezone() {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch (e) {
        return 'UTC';
    }
}

// Format datetime with IANA timezone for display
// Input: UTC ISO string or Date object, timezone identifier
// Output: "YYYY-MM-DD HH:mm:ss Timezone"
function formatWithTimezone(utcInput, timezone = null) {
    const tz = timezone || getSystemTimezone();
    const date = utcInput instanceof Date ? utcInput : new Date(utcInput);

    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });

    const parts = formatter.formatToParts(date);
    const getPart = (type) => parts.find(p => p.type === type).value;

    const year = getPart('year');
    const month = getPart('month');
    const day = getPart('day');
    const hour = getPart('hour');
    const minute = getPart('minute');
    const second = getPart('second');

    return `${year}-${month}-${day} ${hour}:${minute}:${second} ${tz}`;
}

// Format timestamp for storage
// Returns object with UTC ISO string and IANA timezone
function getCurrentTimestamp() {
    return {
        utc: new Date().toISOString(),
        timezone: getSystemTimezone()
    };
}

// Parse formatted timestamp back to storage format
// "2026-02-09 22:02:06 Asia/Shanghai" -> {utc: "2026-02-09T14:02:06Z", timezone: "Asia/Shanghai"}
function parseTimestampToStorage(formattedValue) {
    if (!formattedValue) return null;
    
    // Already an object (new format)
    if (typeof formattedValue === 'object' && formattedValue.utc) {
        return formattedValue;
    }
    
    // New format: "2026-02-09 22:02:06 Asia/Shanghai"
    const newFormatMatch = formattedValue.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ([A-Za-z_\/]+)$/);
    if (newFormatMatch) {
        const [, localDateTime, timezone] = newFormatMatch;
        // Parse local time with timezone to UTC
        // Create a Date that represents the local time in the given timezone
        const [datePart, timePart] = localDateTime.split(' ');
        const [year, month, day] = datePart.split('-').map(Number);
        const [hour, minute, second] = timePart.split(':').map(Number);
        
        // Use Intl to get UTC from local time + timezone
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric',
            hour12: false
        });
        
        // Create a date in UTC, then adjust
        const utcDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
        
        // Get the offset for this timezone at this time
        const parts = formatter.formatToParts(utcDate);
        const getPart = (type) => parts.find(p => p.type === type).value;
        
        // Calculate the offset by comparing
        const localYear = Number(getPart('year'));
        const localMonth = Number(getPart('month'));
        const localDay = Number(getPart('day'));
        const localHour = Number(getPart('hour'));
        const localMinute = Number(getPart('minute'));
        
        // Simple approach: use the local time as if it's in the timezone
        // and construct a date, then get its UTC equivalent
        const testDate = new Date(year, month - 1, day, hour, minute, second);
        const utcString = testDate.toISOString();
        
        return {
            utc: utcString,
            timezone: timezone
        };
    }
    
    // Legacy format: "2026-02-08T08:18:30.317Z" or "2026-02-08 14:28:29+0800"
    // Keep as-is for backward compatibility
    return formattedValue;
}

// Format timestamp for API response
// Handles multiple storage formats:
// - UTC ISO: "2026-02-08T08:18:30.317Z" -> returns {value, type: 'createdAt'}
// - Local+offset: "2026-02-09 07:14:05+0800" -> returns {value, type: 'createdAt'}
// - New format: {utc, timezone} -> converts to local time with IANA timezone
// - With updatedAt: returns updatedAt with type 'updatedAt'
function formatTimestamp(data) {
    if (!data) return null;

    // Handle new format with updatedAt
    if (typeof data === 'object' && data.utc) {
        // Prefer updatedAt if exists
        if (data.updatedAt) {
            const updatedAt = data.updatedAt;
            if (typeof updatedAt === 'object' && updatedAt.utc) {
                return {
                    value: formatWithTimezone(updatedAt.utc, updatedAt.timezone || data.timezone),
                    type: 'updatedAt'
                };
            }
            if (typeof updatedAt === 'string') {
                return {
                    value: formatWithTimezone(updatedAt, data.timezone),
                    type: 'updatedAt'
                };
            }
        }
        // Fallback to createdAt (new format)
        if (data.timezone) {
            return {
                value: formatWithTimezone(data.utc, data.timezone),
                type: 'createdAt'
            };
        }
    }

    // Old formats: string (UTC ISO or Local+offset) -> return as-is with type
    if (typeof data === 'string') {
        return {
            value: data,
            type: 'createdAt'
        };
    }

    return null;
}

// Format observation timestamp with type info
// Returns: { createdAt, updatedAt } with appropriate values based on data
function formatObservationTimestamp(data) {
    if (!data) return { createdAt: null, updatedAt: null };

    // Handle new format with updatedAt
    if (typeof data === 'object' && data.utc) {
        // Prefer updatedAt if exists
        if (data.updatedAt) {
            const updatedAt = data.updatedAt;
            let updatedAtValue;
            if (typeof updatedAt === 'object' && updatedAt.utc) {
                updatedAtValue = formatWithTimezone(updatedAt.utc, updatedAt.timezone || data.timezone);
            } else if (typeof updatedAt === 'string') {
                updatedAtValue = updatedAt;
            }
            return {
                createdAt: formatWithTimezone(data.utc, data.timezone),
                updatedAt: updatedAtValue
            };
        }
        // Fallback to createdAt only
        return {
            createdAt: formatWithTimezone(data.utc, data.timezone),
            updatedAt: null
        };
    }

    // Old formats: string -> return as-is
    if (typeof data === 'string') {
        return {
            createdAt: data,
            updatedAt: null
        };
    }

    return { createdAt: null, updatedAt: null };
}

// Helper to get latest timestamp from observations
function getLatestTimestamp(observations) {
    let latest = null;
    for (const obs of observations) {
        const ts = obs.updatedAt || obs.createdAt;
        if (ts && ts.utc) {
            if (!latest || ts.utc > latest) {
                latest = ts.utc;
            }
        }
    }
    return latest;
}

// The KnowledgeGraphManager class contains all operations to interact with the knowledge graph
export class KnowledgeGraphManager {
    memoryFilePath;
    cache;
    fileLock;
    searchIntegrator;  // Reference to searchIntegrator for index rebuild on data changes
    lastOperation;     // Track last operation for git commit message
    constructor(memoryFilePath, searchIntegrator = null) {
        this.memoryFilePath = memoryFilePath;
        this.cache = null;
        this.searchIntegrator = searchIntegrator;
        this.lastOperation = null;
        this._lockQueue = Promise.resolve();
        this._release = null;
        this._hasFileLock = false;
        this.lockDir = path.join(path.dirname(this.memoryFilePath), '.memory.lock');
    }

    // Set operation context for git commit message (auto-truncated)
    _setOperation(opType, ...details) {
        const detail = details.length > 0 ? ' ' + details.map(d => `"${d}"`).join(', ') : '';
        // Truncate to 50 chars max for commit message
        const full = `${opType}${detail}`;
        this.lastOperation = full.length > 50 ? full.substring(0, 47) + '...' : full;
    }
    
    // Clear cache
    _clearCache() {
        this.cache = null;
    }
    
    // Check if cache is valid: JSONL file unchanged since last load, and within TTL
    async _isCacheValid() {
        if (!this.cache) return false;
        let stat = null;
        try {
            stat = await fs.stat(this.memoryFilePath);
        } catch {
            // File may be missing (fresh instance)
        }
        const fileExists = stat !== null;
        // Another process may have rewritten the same JSONL: reload as soon as
        // mtime/size/existence changes, regardless of the in-memory timestamp
        if (this.cache.fileExists !== fileExists) return false;
        if (fileExists && (this.cache.mtimeMs !== stat.mtimeMs || this.cache.size !== stat.size)) {
            return false;
        }
        const now = Date.now();
        const ttl = 30000;  // 30 seconds TTL fallback
        return (now - this.cache.timestamp) < ttl;
    }
    
    // In-process Promise queue lock: serializes within the same Node.js instance
    async _acquireInProcessLock() {
        let release;
        const wait = new Promise(resolve => { release = resolve; });
        const prev = this._lockQueue;
        this._lockQueue = this._lockQueue.then(() => wait);
        await prev;
        return release;
    }

    // Cross-process file lock via mkdir atomicity (works on Linux/macOS/Windows)
    // Check if a stale lock can be stolen (owner PID is gone)
    async _tryStealLock() {
        try {
            const infoStr = await fs.readFile(path.join(this.lockDir, 'info'), 'utf-8');
            const info = JSON.parse(infoStr);
            const age = Date.now() - (info.ts || 0);

            // Only steal if lock is older than 10 seconds
            if (age < 10000) return false;

            // Check if owner process is still alive
            if (info.pid && info.pid > 0) {
                try {
                    process.kill(info.pid, 0);
                    return false; // still alive
                } catch {
                    // process is dead, safe to steal
                }
            }

            await fs.unlink(path.join(this.lockDir, 'info'));
            await fs.rmdir(this.lockDir);
            return true;
        } catch {
            return false;
        }
    }

    async _acquireFileLock() {
        const maxRetries = 10;
        const retryDelay = 300;

        for (let attempt = 0; attempt < maxRetries; attempt++) {
            try {
                await fs.mkdir(this.lockDir);
                await fs.writeFile(
                    path.join(this.lockDir, 'info'),
                    JSON.stringify({ pid: process.pid, ts: Date.now() })
                );
                this._hasFileLock = true;
                return;
            } catch (err) {
                if (err.code !== 'EEXIST') throw err;

                // Try to steal stale lock before retrying
                if (await this._tryStealLock()) continue;

                if (attempt < maxRetries - 1) {
                    await new Promise(r => setTimeout(r, retryDelay));
                }
            }
        }

        throw new Error(
            `Failed to acquire file lock for ${this.memoryFilePath} ` +
            `- another process may be holding it`
        );
    }

    async _releaseFileLock() {
        if (!this._hasFileLock) return;
        this._hasFileLock = false;
        try {
            await fs.unlink(path.join(this.lockDir, 'info'));
            await fs.rmdir(this.lockDir);
        } catch {
            // best effort - lock may have been stolen due to timeout
        }
    }

    async _acquireLock() {
        const release = await this._acquireInProcessLock();
        try {
            await this._acquireFileLock();
        } catch (err) {
            release();
            throw err;
        }
        this._release = release;
    }

    async _releaseLock() {
        await this._releaseFileLock();
        if (this._release) {
            const release = this._release;
            this._release = null;
            release();
        }
    }

    // Run a function with exclusive access (serializes load-modify-write cycle)
    async _runExclusive(fn) {
        await this._acquireLock();
        try {
            return await fn();
        } finally {
            await this._releaseLock();
        }
    }

    // Close and cleanup resources
    async close() {
        await this._releaseLock();
        await this._removeLockDir();
    }

    async _removeLockDir() {
        try {
            const infoStr = await fs.readFile(path.join(this.lockDir, 'info'), 'utf-8');
            const info = JSON.parse(infoStr);
            if (info.pid === process.pid) {
                await fs.unlink(path.join(this.lockDir, 'info'));
                await fs.rmdir(this.lockDir);
            }
        } catch {
            // best effort
        }
    }
    
    async loadGraph() {
        // Check cache first
        if (await this._isCacheValid()) {
            return this.cache.data;
        }
        // Reloading from disk: the file may have been changed by another
        // process, so the search index is stale too — schedule a rebuild
        this.searchIntegrator?.rebuildIndex();
        
        try {
            const data = await fs.readFile(this.memoryFilePath, "utf-8");
            const lines = data.split("\n").filter(line => line.trim() !== "");
            
            // First pass: collect all items
            const rawEntities = [];
            const rawObservations = [];
            const rawDefinitions = [];
            const rawRelations = [];
            let needsMigration = false;
            
            lines.forEach(line => {
                const item = JSON.parse(line);
                if (item.type === "entity") {
                    // Check if needs migration (has embedded observations)
                    if (item.observations && item.observations.length > 0 && typeof item.observations[0] === "string") {
                        needsMigration = true;
                    }
                    rawEntities.push(item);
                } else if (item.type === "observation") {
                    rawObservations.push(item);
                } else if (item.type === "definition") {
                    rawDefinitions.push(item);
                } else if (item.type === "relation") {
                    rawRelations.push(item);
                }
            });
            
            // If old format detected, migrate to new format
            if (needsMigration) {
                console.error("DETECTED: Old entity format with embedded observations, migrating to centralized storage...");
                const migratedObservations = [];
                const maxId = rawObservations.length > 0 
                    ? Math.max(...rawObservations.map(o => o.id))
                    : 0;
                let nextId = maxId + 1;
                
                // Convert embedded observations to centralized storage
                rawEntities.forEach(entity => {
                    if (entity.observations && Array.isArray(entity.observations)) {
                        const observationIds = [];
                        entity.observations.forEach(obs => {
                            if (typeof obs === "string") {
                                migratedObservations.push({
                                    type: "observation",
                                    id: nextId++,
                                    content: obs,
                                    createdAt: getCurrentTimestamp()
                                });
                                observationIds.push(nextId - 1);
                            } else if (typeof obs === "number") {
                                // Already an ID reference
                                observationIds.push(obs);
                            }
                        });
                        entity.observationIds = observationIds;
                        delete entity.observations;
                    } else {
                        entity.observationIds = entity.observationIds || [];
                    }
                });
                
                console.error(`COMPLETED: Migrated ${migratedObservations.length} observations to centralized storage`);
                
                // Save migrated data
                await this.saveGraph({
                    entities: rawEntities.map(e => ({
                        name: e.name,
                        entityType: e.entityType,
                        definition: e.definition || "",
                        definitionSource: e.definitionSource === undefined || e.definitionSource === null ? null : String(e.definitionSource),
                        observationIds: e.observationIds || []
                    })),
                    observations: rawObservations.concat(migratedObservations),
                    definitions: rawDefinitions,
                    relations: rawRelations
                });
                
                // Return the migrated graph
                const migratedObservationsList = rawObservations.concat(migratedObservations);
                const migratedResult = {
                    entities: rawEntities.map(e => ({
                        name: e.name,
                        entityType: e.entityType,
                        definition: e.definition || "",
                        definitionSource: e.definitionSource === undefined || e.definitionSource === null ? null : String(e.definitionSource),
                        observationIds: e.observationIds || []
                    })),
                    observations: migratedObservationsList,
                    definitions: rawDefinitions,
                    relations: rawRelations,
                    _lastModified: getLatestTimestamp(migratedObservationsList)
                };
                await this._updateCache(migratedResult);
                return migratedResult;
            }
            
            // New format: entities store observationIds (array of numbers)
            const newFormatObservations = rawObservations.map(o => ({
                id: o.id,
                content: o.content,
                createdAt: parseTimestampToStorage(o.createdAt),
                updatedAt: parseTimestampToStorage(o.updatedAt)
            }));
            const newFormatResult = {
                entities: rawEntities.map(e => ({
                    name: e.name,
                    entityType: e.entityType,
                    definition: e.definition || "",
                    definitionSource: e.definitionSource === undefined || e.definitionSource === null ? null : String(e.definitionSource),
                    observationIds: e.observationIds || []
                })),
                observations: newFormatObservations,
                definitions: rawDefinitions.map(d => ({
                    entityName: d.entityName,
                    content: d.content,
                    source: d.source || null,
                    createdAt: parseTimestampToStorage(d.createdAt),
                    updatedAt: parseTimestampToStorage(d.updatedAt)
                })),
                relations: rawRelations.map(r => ({
                    from: r.from,
                    to: r.to,
                    relationType: r.relationType
                })),
                _lastModified: getLatestTimestamp(newFormatObservations)
            };
            await this._updateCache(newFormatResult);
            return newFormatResult;
        }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === "ENOENT") {
                const emptyResult = { entities: [], observations: [], definitions: [], relations: [] };
                await this._updateCache(emptyResult);
                return emptyResult;
            }
            throw error;
        }
    }
    
    // Update cache after graph is modified; record file state so subsequent
    // checks can detect external writes (mtime/size) by other instances
    async _updateCache(graph) {
        let mtimeMs = null;
        let size = null;
        let fileExists = false;
        try {
            const stat = await fs.stat(this.memoryFilePath);
            fileExists = true;
            mtimeMs = stat.mtimeMs;
            size = stat.size;
        } catch {
            // File may not exist yet (fresh instance)
        }
        this.cache = {
            data: graph,
            timestamp: Date.now(),
            fileExists,
            mtimeMs,
            size
        };
        // loadGraph hands out this very object, so a write mutates it in place and
        // there is nothing left to diff against afterwards. Keep a signature copy.
        this._signatures = this._buildSignatures(graph);
    }
    
    /**
     * Entity names whose indexed text this write changed. Observations are shared
     * inodes, so a changed observation dirties every entity that references it -
     * missing one leaves that entity's copy unsearchable while the original stays
     * findable, which is the hardest kind of index bug to notice.
     * @param {object} previous
     * @param {object} next
     * @returns {string[]}
     */
    _entitySignature(entity) {
        return JSON.stringify([
            entity.entityType,
            entity.definition || '',
            entity.definitionSource === undefined ? null : entity.definitionSource,
            entity.observationIds || []
        ]);
    }

    /**
     * Snapshot taken when the graph is loaded, because the graph object handed to
     * callers is mutated in place - by the time saveGraph runs there is no "before".
     * @param {object} graph
     */
    _buildSignatures(graph) {
        return {
            entities: new Map(graph.entities.map((e) => [e.name, this._entitySignature(e)])),
            observations: new Map(graph.observations.map((o) => [o.id, o.content]))
        };
    }

    _dirtyEntityNames(sigs, next) {
        const sig = (e) => this._entitySignature(e);
        const before = new Map(sigs.entities);
        const beforeObs = sigs.observations;
        const nextObs = new Map(next.observations.map((o) => [o.id, o.content]));

        const changedObs = new Set();
        for (const [id, content] of nextObs) {
            if (beforeObs.get(id) !== content) changedObs.add(id);
        }
        for (const id of beforeObs.keys()) {
            if (!nextObs.has(id)) changedObs.add(id);
        }

        const dirty = [];
        for (const e of next.entities) {
            const changed = before.get(e.name) !== sig(e) ||
                (e.observationIds || []).some((id) => changedObs.has(id));
            if (changed) dirty.push(e.name);
            before.delete(e.name);
        }
        for (const name of before.keys()) dirty.push(name);   // deleted entities
        return dirty;
    }

    async saveGraph(graph) {
        // The write path is shared by every mutation, so the entity names are not
        // passed in here - diff against the cached graph instead of asking seven
        // callers to remember.

        const lines = [
            ...graph.entities.map(e => JSON.stringify({
                type: "entity",
                name: e.name,
                entityType: e.entityType,
                definition: e.definition || "",
                definitionSource: e.definitionSource === undefined || e.definitionSource === null ? null : String(e.definitionSource),
                observationIds: e.observationIds || []
            })),
            ...graph.observations.map(o => JSON.stringify({
                type: "observation",
                id: o.id,
                content: o.content,
                createdAt: o.createdAt || null,
                updatedAt: o.updatedAt || null
            })),
            ...graph.definitions.map(d => JSON.stringify({
                type: "definition",
                entityName: d.entityName,
                content: d.content,
                source: d.source || null,
                createdAt: d.createdAt || null,
                updatedAt: d.updatedAt || null
            })),
            ...graph.relations.map(r => JSON.stringify({
                type: "relation",
                from: r.from,
                to: r.to,
                relationType: r.relationType
            })),
        ];
        await fs.writeFile(this.memoryFilePath, lines.join("\n"));
        
        // Clear cache since file was modified
        this._clearCache();
        
        // Rebuild search index in background (non-blocking). Only the entities this
        // write touched are re-indexed; anything wider (or a cache miss) falls back
        // to a full rebuild inside the integrator.
        if (this.searchIntegrator) {
            const dirty = this._signatures ? this._dirtyEntityNames(this._signatures, graph) : null;
            if (dirty && dirty.length > 0 && dirty.length <= 200) {
                this.searchIntegrator.markEntitiesDirty(dirty);
            } else {
                this.searchIntegrator.rebuildIndex();
            }
        }

        // The diff above consumed the previous snapshot - replace it now, not before,
        // or the two sides are the same object and nothing ever looks dirty.
        this._signatures = this._buildSignatures(graph);
        
        // Auto-commit to git if enabled
        console.error('[Git] About to call autoCommit');
        await gitSync.autoCommit(this.memoryFilePath, this.lastOperation);
        console.error('[Git] autoCommit returned');
    }
    async createEntity(entities) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        const now = getCurrentTimestamp();
        
        // Get next observation ID
        let maxObsId = graph.observations.length > 0 
            ? Math.max(...graph.observations.map(o => o.id))
            : 0;
        
        const newEntities = [];
        const skippedEntities = [];
        
        for (const entity of entities) {
            // Check if entity already exists
            if (graph.entities.some(e => e.name === entity.name)) {
                skippedEntities.push(entity.name);
                continue;
            }
            
            // Create centralized observations and get their IDs
            const observationIds = [];
            if (entity.observations && Array.isArray(entity.observations)) {
                for (const content of entity.observations) {
                    // Check if same observation content already exists
                    const existing = graph.observations.find(o => o.content === content);
                    if (existing) {
                        observationIds.push(existing.id);
                    } else {
                        const newId = ++maxObsId;
                        graph.observations.push({
                            id: newId,
                            content: content,
                            createdAt: getCurrentTimestamp()
                        });
                        observationIds.push(newId);
                    }
                }
            }
            
            graph.entities.push({
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition || "",
                definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
                observationIds: observationIds
            });
            
            newEntities.push({
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition || "",
                definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
                observationIds: observationIds
            });
        }
        
        // Set operation context for git commit
        const newNames = newEntities.map(e => e.name);
        this._setOperation('createEntity', ...newNames);
        
        await this.saveGraph(graph);
        
        // Build result message
        const created = newEntities.length;
        const skipped = skippedEntities.length;
        
        const createdNames = newEntities.map(e => e.name).join(', ');
        let message = `Created ${created} entities: ${createdNames}`;
        if (skipped > 0) {
            message += `; Skipped duplicates: ${skippedEntities.join(', ')}`;
        }
        
        return {
            newEntities: newEntities,
            skippedEntities: skippedEntities,
            message: message
        };
        });
    }
    async createRelation(relations) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        const entityNames = new Set(graph.entities.map(e => e.name));
        for (const r of relations) {
            if (!entityNames.has(r.from)) {
                throw new Error(`Entity "${r.from}" not found - create it first before adding relations`);
            }
            if (!entityNames.has(r.to)) {
                throw new Error(`Entity "${r.to}" not found - create it first before adding relations`);
            }
        }
        const newRelations = relations.filter(r => !graph.relations.some(existingRelation => existingRelation.from === r.from &&
            existingRelation.to === r.to &&
            existingRelation.relationType === r.relationType));
        graph.relations.push(...newRelations);
        
        // Set operation context for git commit
        const relDescs = newRelations.map(r => `${r.relationType}: ${r.from}→${r.to}`);
        this._setOperation('createRelation', ...relDescs);
        
        await this.saveGraph(graph);
        return newRelations;
        });
    }
    /**
     * Add observations to entities
     * 
     * Supports two modes:
     * 1. Create new observations: provide 'contents' array
     *    - Deduplication: if content already exists, links to existing observation
     * 2. Link to existing observations: provide 'observationId' or 'observationIds'
     *    - For observation reuse across multiple entities
     * 
     * @param {Array} observations - Array of { entityName, contents?, observationIds? }
     */
    async addObservation(observations) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        
        // Get next observation ID
        let maxObsId = graph.observations.length > 0 
            ? Math.max(...graph.observations.map(o => o.id))
            : 0;
        
        const results = [];
        
        for (const o of observations) {
            const entity = graph.entities.find(e => e.name === o.entityName);
            if (!entity) {
                throw new Error(`Entity with name "${o.entityName}" not found`);
            }
            
            entity.observationIds = entity.observationIds || [];
            
            const newIds = [];
            const linkedIds = [];
            const newContents = [];
            
            // Mode 2: Link to existing observations by ID(s)
            if (o.observationIds !== undefined) {
                for (const obsId of o.observationIds) {
                    const obs = graph.observations.find(obs => obs.id === obsId);
                    if (!obs) {
                        throw new Error(`Observation with ID "${obsId}" not found`);
                    }
                    if (!entity.observationIds.includes(obsId)) {
                        entity.observationIds.push(obsId);
                        linkedIds.push(obsId);
                    }
                }
            }
            
            // Mode 1: Create new observations by content (only if no observationIds provided)
            if (o.contents && !o.observationIds) {
                for (const content of o.contents) {
                    // Check if same observation already exists (deduplication)
                    const existingObs = graph.observations.find(obs => obs.content === content);
                    
                    if (existingObs) {
                        // Add existing observation ID if not already linked
                        if (!entity.observationIds.includes(existingObs.id)) {
                            entity.observationIds.push(existingObs.id);
                            linkedIds.push(existingObs.id);
                        }
                    } else {
                        // Create new centralized observation
                        const newId = ++maxObsId;
                        graph.observations.push({
                            id: newId,
                            content: content,
                            createdAt: getCurrentTimestamp()
                        });
                        entity.observationIds.push(newId);
                        newIds.push(newId);
                        newContents.push(content);
                    }
                }
            }
            
            results.push({
                entityName: o.entityName,
                addedObservations: newContents.length > 0 ? newContents : undefined,
                addedObservationIds: newIds.length > 0 ? newIds : undefined,
                linkedObservationIds: linkedIds.length > 0 ? linkedIds : undefined
            });
        }
        
        // Set operation context for git commit
        this._setOperation('addObservation', ...results.map(r => r.entityName));
        
        await this.saveGraph(graph);
        return results;
        });
    }
    async deleteEntity(entityNames) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        
        // Capture deleted entities and relations for potential undo
        const deletedEntities = graph.entities.filter(e => entityNames.includes(e.name));
        const deletedRelations = graph.relations.filter(r => entityNames.includes(r.from) || entityNames.includes(r.to));
        
        graph.entities = graph.entities.filter(e => !entityNames.includes(e.name));
        graph.relations = graph.relations.filter(r => !entityNames.includes(r.from) && !entityNames.includes(r.to));
        
        // Set operation context for git commit
        this._setOperation('deleteEntity', ...entityNames);
        
        await this.saveGraph(graph);
        
        return {
            deletedEntities,
            deletedRelations
        };
        });
    }
    async unlinkObservation(observationIds, entityNames) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        const warnings = [];
        const results = [];
        
        const obsIds = Array.isArray(observationIds) ? observationIds : [observationIds];
        const entNames = Array.isArray(entityNames) ? entityNames : (entityNames ? [entityNames] : []);
        
        for (const obsId of obsIds) {
            const obs = graph.observations.find(o => o.id === obsId);
            
            if (!obs) {
                warnings.push(`Observation ID ${obsId} not found`);
                results.push({
                    observationId: obsId,
                    removedFrom: [],
                    notFoundEntities: entNames,
                    message: "Observation not found"
                });
                continue;
            }
            
            const removedFrom = [];
            const notFoundEntities = [];
            
            for (const entityName of entNames) {
                const entity = graph.entities.find(e => e.name === entityName);
                
                if (!entity) {
                    notFoundEntities.push(entityName);
                    continue;
                }
                
                if (!entity.observationIds.includes(obs.id)) {
                    warnings.push(`Observation ID ${obsId} not linked to entity "${entityName}"`);
                    continue;
                }
                
                // Remove link only (observation stays as orphan)
                entity.observationIds = entity.observationIds.filter(id => id !== obs.id);
                removedFrom.push(entityName);
            }
            
            results.push({
                observationId: obs.id,
                originalContent: obs.content,
                removedFrom: removedFrom,
                notFoundEntities: notFoundEntities,
                // Full observation data for potential undo
                observationData: {
                    id: obs.id,
                    content: obs.content,
                    createdAt: obs.createdAt,
                    updatedAt: obs.updatedAt
                }
            });
            
            if (notFoundEntities.length > 0) {
                warnings.push(`Entities not found for observation ID ${obsId}: ${notFoundEntities.join(', ')}`);
            }
        }
        
        // Set operation context for git commit
        const opDetails = obsIds.map(id => `obs#${id}`);
        this._setOperation('unlinkObservation', ...opDetails);
        
        await this.saveGraph(graph);
        
        return {
            success: true,
            warnings: warnings,
            results: results
        };
        });
    }
    async deleteRelation(relations) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        graph.relations = graph.relations.filter(r => !relations.some(delRelation => r.from === delRelation.from &&
            r.to === delRelation.to &&
            r.relationType === delRelation.relationType));
        
        // Set operation context for git commit
        const relDescs = relations.map(r => `${r.from}→${r.to}`);
        this._setOperation('deleteRelation', ...relDescs);
        
        await this.saveGraph(graph);
        });
    }
    async recycleObservation(observationIds, force = false) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        const results = [];
        const warnings = [];
        const deleted = [];
        const skipped = [];

        for (const obsId of observationIds) {
            const observation = graph.observations.find(o => o.id === obsId);

            if (!observation) {
                warnings.push(`Observation with id ${obsId} not found`);
                continue;
            }

            // Find all entities that reference this observation
            const referencingEntities = graph.entities.filter(e =>
                e.observationIds && e.observationIds.includes(obsId)
            );

            if (referencingEntities.length === 0) {
                // Orphan observation - safe to delete
                graph.observations = graph.observations.filter(o => o.id !== obsId);
                deleted.push({
                    observationId: obsId,
                    content: observation.content,
                    referencedBy: []
                });
            } else if (force) {
                // Force delete - remove from all entities and delete
                const referencedByInfo = referencingEntities.map(e => ({
                    entityName: e.name,
                    observationIds: e.observationIds.filter(id => id !== obsId)
                }));

                referencingEntities.forEach(e => {
                    e.observationIds = e.observationIds.filter(id => id !== obsId);
                });

                graph.observations = graph.observations.filter(o => o.id !== obsId);

                deleted.push({
                    observationId: obsId,
                    content: observation.content,
                    referencedBy: referencedByInfo,
                    forceDeleted: true
                });

                warnings.push(`Force deleted observation ${obsId} from entities: ${referencingEntities.map(e => e.name).join(', ')}`);
            } else {
                // Not orphan and not force - skip and warn
                skipped.push({
                    observationId: obsId,
                    content: observation.content,
                    referencedBy: referencingEntities.map(e => e.name)
                });
            }
        }

        // Group skipped observations by referencing entity: still referenced by "A": obs 1,2; ...
        const referencedByEntity = new Map();
        for (const item of skipped) {
            for (const entityName of item.referencedBy) {
                if (!referencedByEntity.has(entityName)) {
                    referencedByEntity.set(entityName, []);
                }
                referencedByEntity.get(entityName).push(item.observationId);
            }
        }
        for (const [entityName, obsIds] of referencedByEntity) {
            const ids = obsIds.sort((a, b) => a - b).join(',');
            warnings.push(`still referenced by "${entityName}": obs ${ids}`);
        }

        // Append the force hint once at the end instead of repeating it per skipped observation
        if (skipped.length > 0) {
            warnings.push('Use force=true to force delete.');
        }

        // Set operation context for git commit
        this._setOperation('recycleObservation', `deleted:${deleted.length},skipped:${skipped.length}`);

        await this.saveGraph(graph);

        return {
            success: true,
            deleted: deleted,
            skipped: skipped,
            warnings: warnings
        };
        });
    }
    async setDefinition(entityName, content, source = null) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        // Ensure entity exists
        const entity = graph.entities.find(e => e.name === entityName);
        if (!entity) {
            throw new Error(`Entity with name "${entityName}" not found`);
        }
        // Check if definition already exists
        const existingIndex = graph.definitions.findIndex(d => d.entityName === entityName);
        const timestamp = getCurrentTimestamp();
        const definition = {
            entityName,
            content,
            source,
            createdAt: existingIndex === -1 ? timestamp : graph.definitions[existingIndex].createdAt,
            updatedAt: timestamp
        };
        if (existingIndex !== -1) {
            // Update existing definition
            graph.definitions[existingIndex] = definition;
        } else {
            // Create new definition
            graph.definitions.push(definition);
        }
        
        // Set operation context for git commit
        this._setOperation('setDefinition', entityName);
        
        await this.saveGraph(graph);
        });
    }
    async updateNode(updates) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();
        const now = getCurrentTimestamp();
        const results = [];

        for (const update of updates) {
            const {
                entityName,
                name,
                definition,
                entityType,
                definitionContent,
                definitionSource,
                observationUpdates
            } = update;

            const entity = graph.entities.find(e => e.name === entityName);

            if (!entity) {
                throw new Error(`Entity with name "${entityName}" not found`);
            }

            // Track old name for relation updates
            const oldName = entity.name;
            let nameChanged = false;

            // Update entity fields
            if (name !== undefined && name !== oldName) {
                entity.name = name;
                nameChanged = true;
            }
            if (definition !== undefined) entity.definition = definition;
            if (definitionSource !== undefined) entity.definitionSource = definitionSource;
            if (entityType !== undefined) entity.entityType = entityType;

            // Update related relations if entity name changed
            if (nameChanged) {
                // Update 'from' references
                graph.relations.forEach(r => {
                    if (r.from === oldName) {
                        r.from = name;
                    }
                });
                // Update 'to' references
                graph.relations.forEach(r => {
                    if (r.to === oldName) {
                        r.to = name;
                    }
                });
            }

            // Handle observation updates (copy-on-write)
            if (observationUpdates && Array.isArray(observationUpdates)) {
                let maxObsId = graph.observations.length > 0 
                    ? Math.max(...graph.observations.map(o => o.id))
                    : 0;
                
                for (const obsUpdate of observationUpdates) {
                    const { oldContent, newContent } = obsUpdate;
                    
                    const existingObs = graph.observations.find(o => o.content === oldContent);
                    
                    if (existingObs) {
                        const otherEntities = graph.entities.filter(e => 
                            e.name !== entityName && 
                            e.observationIds?.includes(existingObs.id)
                        );
                        
                        if (otherEntities.length > 0) {
                            const newId = ++maxObsId;
                            graph.observations.push({
                                id: newId,
                                content: newContent,
                                createdAt: existingObs.createdAt,
                                updatedAt: getCurrentTimestamp()  // CoW creates new observation with updatedAt
                            });
                            entity.observationIds = entity.observationIds.map(id => 
                                id === existingObs.id ? newId : id
                            );
                        } else {
                            existingObs.content = newContent;
                            existingObs.updatedAt = getCurrentTimestamp();  // Direct update also sets updatedAt
                        }
                    }
                }
            }
            
            results.push({
                entityName: entity.name,
                updated: {
                    name: entity.name,
                    definition: entity.definition,
                    entityType: entity.entityType,
                    observationIds: entity.observationIds
                }
            });
        }
        
        // Set operation context for git commit
        const updatedNames = updates.map(u => u.entityName);
        this._setOperation('updateNode', ...updatedNames);
        
        await this.saveGraph(graph);
        return results;
        });
    }
    async getOrphanObservation() {
        const graph = await this.loadGraph();
        
        // Collect all observation IDs that are referenced by any entity
        const referencedIds = new Set();
        graph.entities.forEach(entity => {
            (entity.observationIds || []).forEach(id => referencedIds.add(id));
        });
        
        // Find observations not referenced by any entity
        const orphanObservations = graph.observations.filter(obs => !referencedIds.has(obs.id));
        
        return orphanObservations.map(obs => ({
            id: obs.id,
            content: obs.content,
            createdAt: obs.createdAt || null,
            updatedAt: obs.updatedAt || null
        }));
    }
    // Apply one observation update to the in-memory graph. Pure mutation: the
    // caller owns persistence, so a batch pays for one saveGraph instead of N.
    _applyObservationUpdate(graph, observationId, newContent) {
        const observation = graph.observations.find(o => o.id === observationId);
        if (!observation) {
            throw new Error(`Observation with id ${observationId} not found`);
        }

        // Update the observation content - all linked entities will see this change
        observation.content = newContent;
        observation.updatedAt = getCurrentTimestamp();  // Track when observation was updated

        // Find all entities that reference this observation
        const linkedEntities = graph.entities
            .filter(e => e.observationIds?.includes(observationId))
            .map(e => e.name);

        return {
            observationId: observationId,
            oldContent: observation.content,
            newContent: newContent,
            linkedEntities: linkedEntities,
            updatedAt: formatTimestamp(getCurrentTimestamp())?.value,
            createdAt: formatTimestamp(observation.createdAt)?.value
        };
    }

    async _updateObservationSingle(observationId, newContent) {
        return this._runExclusive(async () => {
        const graph = await this.loadGraph();

        const result = this._applyObservationUpdate(graph, observationId, newContent);

        // Set operation context for git commit
        const contentPreview = newContent.length > 20 ? newContent.substring(0, 17) + '...' : newContent;
        this._setOperation('updateObservation', String(observationId), contentPreview);

        await this.saveGraph(graph);

        return result;
        });
    }

    async listNode() {
        const graph = await this.loadGraph();
        
        // Combine entity info with its definition (without observations)
        const nodes = graph.entities.map(entity => {
            return {
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition || "",
                definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource)
            };
        });
        return nodes;
    }
    async howWork() {
        return await getSkillContent();
    }
    async updateObservation(updates) {
        // Defensive: ensure updates is an array
        const updateArray = Array.isArray(updates) ? updates : [];
        if (updateArray.length === 0) return [];

        // A single update keeps the per-item load/save path
        if (updateArray.length === 1) {
            const single = updateArray[0];
            return [await this._updateObservationSingle(single.observationId, single.newContent)];
        }

        // Batch: one load, one save, one commit and one index rebuild for the
        // whole group instead of one per item. Atomic: a bad id aborts the whole
        // batch before anything is written.
        return this._runExclusive(async () => {
            const graph = await this.loadGraph();
            const results = [];
            for (const u of updateArray) {
                results.push(this._applyObservationUpdate(graph, u.observationId, u.newContent));
            }

            const firstId = updateArray[0].observationId;
            const lastId = updateArray[updateArray.length - 1].observationId;
            this._setOperation('updateObservation',
                `${updateArray.length} items`, `#${firstId}-${lastId}`);

            await this.saveGraph(graph);
            return results;
        });
    }
    async listGraph() {
        return this.loadGraph();
    }
    async searchNode(query) {
        const graph = await this.loadGraph();
        
        // Parse keywords
        const keywords = query.split(/\s+/).filter(k => k.length >= 2);
        
        // Create observation content lookup
        const obsContentMap = new Map();
        graph.observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });
        
        // Helper: check if content contains any keyword
        const containsKeyword = (content) => {
            if (!content) return false;
            return keywords.some(kw => content.toLowerCase().includes(kw.toLowerCase()));
        };
        
        // Filter entities by relevance
        const relevantEntities = [];
        const entityObservationMap = new Map(); // entity name -> relevant observation IDs
        
        for (const entity of graph.entities) {
            let isRelevant = false;
            const relevantObsIds = [];
            
            // Check entity name
            if (keywords.some(kw => entity.name.toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check entityType
            if (!isRelevant && entity.entityType && 
                keywords.some(kw => entity.entityType.toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check definition
            if (!isRelevant && entity.definition && 
                keywords.some(kw => (entity.definition || "").toLowerCase().includes(kw.toLowerCase()))) {
                isRelevant = true;
            }
            
            // Check observations - only collect those with keywords
            const entityObs = (entity.observationIds || [])
                .map(id => ({ id, content: obsContentMap.get(id) }))
                .filter(o => o.content !== undefined);
            
            for (const obs of entityObs) {
                if (containsKeyword(obs.content)) {
                    if (!isRelevant) isRelevant = true;
                    relevantObsIds.push(obs.id);
                }
            }
            
            if (isRelevant) {
                relevantEntities.push(entity);
                entityObservationMap.set(entity.name, relevantObsIds);
            }
        }
        
        // Collect relevant observations only (those with keywords)
        const relevantObservationIds = new Set();
        relevantEntities.forEach(entity => {
            const obs = (entity.observationIds || []).map(id => ({ id, content: obsContentMap.get(id) }));
            for (const o of obs) {
                if (containsKeyword(o.content)) {
                    relevantObservationIds.add(o.id);
                }
            }
        });
        
                const relevantObservations = Array.from(relevantObservationIds)
            .map(id => {
                const obs = graph.observations.find(o => o.id === id);
                return obs ? {
                    id: obs.id,
                    content: obs.content,
                    createdAt: formatTimestamp(obs.createdAt)?.value || null,
                    updatedAt: formatTimestamp(obs.updatedAt)?.value || null
                } : null;
            })
            .filter(o => o !== null);
        
        // Filter relations to only those where BOTH from AND to are relevant entities
        // AND the relation itself contains a keyword (optional, stricter filtering)
        const relevantRelationTypes = ['related_to', 'knows', 'connected_to', 'part_of', 'type_of'];
        const cleanRelations = graph.relations
            .filter(r => 
                relevantEntities.some(e => e.name === r.from) && 
                relevantEntities.some(e => e.name === r.to)
            )
            .slice(0, 20) // Limit relations to avoid overload
            .map(r => ({
                from: r.from,
                to: r.to,
                relationType: r.relationType
            }));
        
        // Clean entities
        const cleanedEntities = relevantEntities.map(entity => ({
            name: entity.name,
            entityType: entity.entityType,
            definition: entity.definition || "",
            definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
            observationIds: entity.observationIds || []
        }));
        
        return {
            entities: cleanedEntities,
            relations: cleanRelations,
            observations: relevantObservations
        };
    }
    
    async readNode(names) {
        const graph = await this.loadGraph();
        // Filter entities
        const filteredEntities = graph.entities.filter(e => names.includes(e.name));
        
        // Create observation content lookup
        const obsContentMap = new Map();
        graph.observations.forEach(obs => {
            obsContentMap.set(obs.id, obs.content);
        });
        
        // Enhance entities with observation content
        const enhancedEntities = filteredEntities.map(entity => ({
            ...entity,
            observations: (entity.observationIds || [])
                .map(id => obsContentMap.get(id))
                .filter(content => content !== undefined)
        }));
        
        // Create a Set of filtered entity names for quick lookup
        const filteredEntityNames = new Set(filteredEntities.map(e => e.name));
        // Filter relations where from OR to is in the filtered entities
        const filteredRelations = graph.relations.filter(r => 
            filteredEntityNames.has(r.from) || filteredEntityNames.has(r.to)
        );
        // Filter observations referenced by filtered entities
        const filteredObservations = graph.observations.filter(o => 
            filteredEntities.some(e => e.observationIds?.includes(o.id))
        );
        
        // Clean entities to match output schema
        const cleanedEntities = enhancedEntities.map(entity => ({
            name: entity.name,
            entityType: entity.entityType,
            definition: entity.definition || "",
            definitionSource: entity.definitionSource === undefined || entity.definitionSource === null ? null : String(entity.definitionSource),
            observationIds: entity.observationIds || []
        }));
        
        // Enrich relations with to-entity details inline
        const enrichedRelations = filteredRelations.map(relation => {
            const toEntity = graph.entities.find(e => e.name === relation.to);
            return {
                from: relation.from,
                to: {
                    name: relation.to,
                    entityType: toEntity?.entityType || "unknown",
                    definition: toEntity?.definition || ""
                },
                relationType: relation.relationType
            };
        });
        
        // Clean observations to match schema
        const cleanObservations = filteredObservations.map(o => ({
            id: o.id,
            content: o.content,
            createdAt: o.createdAt || null,
            updatedAt: o.updatedAt || null
        }));

        const filteredGraph = {
            entities: cleanedEntities,
            relations: enrichedRelations,
            observations: cleanObservations
        };
        return filteredGraph;
    }

    async readObservation(ids) {
        const graph = await this.loadGraph();
        const results = [];

        for (const id of ids) {
            const observation = graph.observations.find(o => o.id === id);
            if (observation) {
                results.push({
                    id: observation.id,
                    content: observation.content,
                    createdAt: observation.createdAt || null,
                    updatedAt: observation.updatedAt || null
                });
            }
        }

        return results;
    }
}
let knowledgeGraphManager;
let searchIntegrator;
// Zod schemas for entities and relations
// Normalize entityType to multi-dimensional path format
function formatEntityType(type) {
    if (!type || (!type.includes('/') && !type.includes('|'))) return type;
    const paths = type.split('|').map(p => p.trim()).filter(Boolean).map(p => {
        let normalized = p.startsWith('/') ? p : '/' + p;
        normalized = normalized.endsWith('/') ? normalized : normalized + '/';
        return normalized;
    });
    return [...new Set(paths)].join('|');
}

const EntitySchema = z.object({
    name: z.string().describe("The name of the entity"),
    entityType: z.string().describe("The type of the entity").transform(formatEntityType),
    definition: z.string().describe("The definition of the entity"),
    definitionSource: z.string().optional().describe("Source of the definition - prefer URL, filename, or book title"),
    observations: z.array(z.string()).optional().default([]).describe("Observation contents")
});
const EntityOutputSchema = z.object({
    name: z.string(),
    entityType: z.string(),
    definition: z.string(),
    definitionSource: z.string().nullable(),
    observationIds: z.array(z.number())
});
const SearchNodeEntitySchema = z.object({
    name: z.string(),
    entityType: z.string(),
    definition: z.string(),
    definitionSource: z.string().nullable(),
    observationIds: z.array(z.number())
}).catchall(z.unknown());  // Allow _related for related entities
const RelationSchema = z.object({
    from: z.string().describe("The name of the entity where the relation starts"),
    to: z.string().describe("The name of the entity where the relation ends"),
    relationType: z.string().describe("The type of the relation")
});
const ObservationSchema = z.object({
    id: z.number(),
    content: z.string(),
    createdAt: z.string().nullable()
});
// The server instance and tools exposed to Claude
// Console buffer for getConsole tool (with deduplication)
const consoleBuffer = [];
const seenMessages = new Set();
// Override console.error to capture messages
const originalConsoleError = console.error;
console.error = (...args) => {
    const message = args.join(' ').trim();
    if (!seenMessages.has(message)) {
        seenMessages.add(message);
        consoleBuffer.push(message);
    }
    originalConsoleError.apply(console, args);
};
const server = createMemfsServer();
function createMemfsServer() {
const server = new McpServer({
    name: "MemFS",
    version: VERSION,
});
// Register getConsole tool
server.registerTool("getConsole", {
    title: "Get Console",
    description: "MemFS server console: retrieve buffered logs and recent git commits.",
    inputSchema: {
        logs: z.number().optional().default(15).describe("Number of recent git commits to show (only when GITAUTOCOMMIT is enabled)"),
        reloadnow: z.boolean().optional().default(false).describe("Force reload graph from disk after external git operations (pull/checkout/merge) — clears memory cache and rebuilds search index"),
        easterEgg: z.boolean().optional().default(false).describe("Easter egg activated")
    },
}, async ({ logs, reloadnow, easterEgg }) => {
    const lines = [];
    
    // Force reload on demand (e.g., after external git operations)
    if (reloadnow) {
        console.error('[MCP Server] Reload requested: clearing memory cache');
        SKILL_CONTENT = null;  // also reload SKILL.md
        const reloadStart = Date.now();
        knowledgeGraphManager._clearCache();
        searchIntegrator.isIndexed = false;
        const reloaded = await knowledgeGraphManager.loadGraph();
        const rlEntityCount = reloaded.entities.length;
        const rlObsCount = reloaded.observations.length;
        const rlRelCount = reloaded.relations.length;
        await searchIntegrator.ensureIndex('Index rebuilt');
        const rlElapsed = Date.now() - reloadStart;
        const rlIndexSize = searchIntegrator.getIndexSize();
        const rlSizeStr = rlIndexSize >= 1024 * 1024
            ? `${(rlIndexSize / (1024 * 1024)).toFixed(2)} MB`
            : rlIndexSize >= 1024
                ? `${(rlIndexSize / 1024).toFixed(2)} KB`
                : `${rlIndexSize} B`;
        console.error(`[Stats] Reloaded: ${rlEntityCount} entities | ${rlObsCount} observations | ${rlRelCount} relations | ${rlSizeStr} | ${rlElapsed}ms`);
    }
    
    // Add buffered messages
    for (const msg of consoleBuffer) {
        lines.push(msg);
    }
    
    // Get recent git log if git sync is enabled and initialized
    if (gitSync.isEnabled() && gitSync.initialized) {
        // Format: %h %an <%ae> %s (short hash, author name, email, subject)
        const logCount = Math.min(Math.max(1, logs || 20), 100);
        const logResult = await gitSync.execGit(['log', `--format=%h %an <%ae> %s`, `-${logCount}`], gitSync.memoryDir);
        if (logResult.success) {
            const commits = logResult.output.trim().split('\n');
            for (const commit of commits) {
                lines.push(`[Git] ${commit}`);
            }
        }
    }
    
    // Add current stats
    try {
        const graph = await knowledgeGraphManager.loadGraph();
        const nowEntityCount = graph.entities.length;
        const nowObservationCount = graph.observations.length;
        const nowRelationCount = graph.relations.length;
        const nowIndexSize = searchIntegrator.getIndexSize();
        const nowIndexSizeStr = nowIndexSize >= 1024 * 1024
            ? `${(nowIndexSize / (1024 * 1024)).toFixed(2)} MB`
            : nowIndexSize >= 1024
                ? `${(nowIndexSize / 1024).toFixed(2)} KB`
                : `${nowIndexSize} B`;
        lines.push('');
        lines.push(`[Stats] ${nowEntityCount} entities | ${nowObservationCount} observations | ${nowRelationCount} relations | index ${nowIndexSizeStr} | now at [utc:${new Date().toISOString()}]`);
    } catch (e) {
        // best effort
    }

    // Easter eggs: Vsinger birthdays + Ada Lovelace
    if (easterEgg) {
        lines.push('');
        lines.push('🎸 乐正司百曲，绫动万年红 —— 阿绫11周年生日快乐！[v2.4.12]');
        lines.push('🎤 华风夏韵，洛水天依 —— 洛天依14周年生日快乐！[v3.7.12]');
        lines.push('🎹 商音落键，摩柯蓝 0080FF —— 徵羽摩柯8周年生日快乐！[v3.12.10]');
        lines.push('🧮 诗人之女，代码之始 —— 阿达·洛芙莱斯211周年诞辰！[v3.12.10]');
    }
    
    return {
        content: [{ type: "text", text: lines.join('\n') }],
        jsonContent: {}
    };
});
// Register create_entities tool
server.registerTool("createEntity", {
    title: "Create Entity",
    description: "Create multiple entities with names, types, and definitions. Skips duplicate entities - use updateNode to modify existing ones.",
    inputSchema: {
        entities: withArrayFallback(z.array(EntitySchema))
    },
}, async ({ entities }) => {
    const result = await knowledgeGraphManager.createEntity(entities);
    return {
        content: [{ type: "text", text: result.message }],
        jsonContent: { 
            entities: result.newEntities,
            skipped: result.skippedEntities
        }
    };
});
// Register create_relations tool
server.registerTool("createRelation", {
    title: "Create Relation",
    description: "Create multiple relations between entities. Use active voice for relation types (e.g., 'includes', 'relates to', 'follows').",
    inputSchema: {
        relations: withArrayFallback(z.array(RelationSchema))
    },
}, async ({ relations }) => {
    const result = await knowledgeGraphManager.createRelation(relations);
    return {
        content: [{ type: "text", text: `Created ${result.length} relations` }],
        jsonContent: { relations: result }
    };
});
// Register add_observations tool
 server.registerTool("addObservation", {
    title: "Add Observation",
    description: "Add observations to multiple entities. Each item MUST include mode: 'create' (with entityName + contents) or 'link' (with entityName + observationIds). Mode is a required discriminated field, not inferred from other fields; items without it are rejected.",
    inputSchema: {
        observations: withArrayFallback(z.array(z.discriminatedUnion('mode', [
            z.object({
                mode: z.literal('create'),
                entityName: z.string().describe("The name of the entity to add the observations to"),
                contents: z.array(z.string()).describe("Create new observations with these contents (deduplication applies)")
            }),
            z.object({
                mode: z.literal('link'),
                entityName: z.string().describe("The name of the entity to add the observations to"),
                observationIds: z.union([z.number(), z.array(z.number())]).describe("Observation ID(s) to link to this entity (single number or array)")
            })
        ])))
    },
 }, async ({ observations }) => {
    // Normalize discriminated union to internal format
    const internalObs = observations.map(o => ({
        entityName: o.entityName,
        contents: o.mode === 'create' ? o.contents : undefined,
        observationIds: o.mode === 'link'
            ? (Array.isArray(o.observationIds) ? o.observationIds : [o.observationIds])
            : undefined
    }));
    const result = await knowledgeGraphManager.addObservation(internalObs);
    const allNewIds = result.flatMap(r => r.addedObservationIds || []);
    const allLinkedIds = result.flatMap(r => r.linkedObservationIds || []);
    const msgParts = [];
    if (allNewIds.length > 0) msgParts.push(`new obs IDs: [${allNewIds.join(', ')}]`);
    if (allLinkedIds.length > 0) msgParts.push(`linked IDs: [${allLinkedIds.join(', ')}]`);
    return {
        content: [{ type: "text", text: `Added observations to ${result.length} entities, ${msgParts.join(', ')}` }],
        jsonContent: { results: result }
    };
 });
// Register delete_entities tool
server.registerTool("deleteEntity", {
    title: "Delete Entity",
    description: "Delete multiple entities and all their associated relations. Returns full entity JSON for potential undo.",
    inputSchema: {
        entityNames: z.array(z.string()).describe("An array of entity names to delete")
    },
}, async ({ entityNames }) => {
    const result = await knowledgeGraphManager.deleteEntity(entityNames);
    const names = result.deletedEntities.map(e => e.name).join(', ');
    return {
        content: [{ type: "text", text: `Deleted entities: ${names}` }],
        jsonContent: { 
            success: true, 
            message: `Deleted entities: ${names}`,
            deletedEntities: result.deletedEntities,
            deletedRelations: result.deletedRelations
        }
    };
});
// Register unlink_observations tool
server.registerTool("unlinkObservation", {
    title: "Unlink Observation",
    description: "Remove observation links from entities by observation ID. Returns full observation content for potential undo.",
    inputSchema: {
        observationIds: z.array(z.number()).describe("Observation IDs to unlink"),
        entityNames: z.array(z.string()).describe("Entity names to unlink from (omit to unlink from all)")
    },
}, async ({ observationIds, entityNames }) => {
    const result = await knowledgeGraphManager.unlinkObservation(observationIds, entityNames);
    const unlinkedIds = result.results.filter(r => r.observationId).map(r => r.observationId);
    const contents = result.results.filter(r => r.originalContent).map(r => `"${r.originalContent.substring(0, 20)}..."`);
    const warningText = result.warnings.length > 0 
        ? `Warnings: ${result.warnings.join('; ')}` 
        : "";
    return {
        content: [{ type: "text", text: `Unlinked observations: [${unlinkedIds.join(', ')}]${warningText ? ' ' + warningText : ''}` }],
        jsonContent: result
    };
});
// Register delete_relations tool
server.registerTool("deleteRelation", {
    title: "Delete Relation",
    description: "Delete multiple relations from the knowledge graph.",
    inputSchema: {
        relations: z.array(RelationSchema).describe("An array of relations to delete")
    },
}, async ({ relations }) => {
    await knowledgeGraphManager.deleteRelation(relations);
    return {
        content: [{ type: "text", text: `Deleted ${relations.length} relations` }],
        jsonContent: { success: true, message: `Deleted ${relations.length} relations` }
    };
});
// Register recycle_observation tool
server.registerTool("recycleObservation", {
    title: "Recycle Observation",
    description: "Permanently delete observations. Orphaned observations are deleted directly. Referenced observations are skipped unless force=true. Returns original content for potential undo.",
    inputSchema: {
        observationIds: z.array(z.number()).describe("Array of observation IDs to permanently delete"),
        force: z.boolean().optional().default(false).describe("Force delete even if observation is still referenced by entities. Must ask for user confirmation before using.")
    },
}, async ({ observationIds, force }) => {
    const result = await knowledgeGraphManager.recycleObservation(observationIds, force);
    const warningText = result.warnings.length > 0
        ? `Warnings: ${result.warnings.join('; ')}`
        : "";
    return {
        content: [{ type: "text", text: `Recycled ${result.deleted.length} observation(s), skipped ${result.skipped.length}. ${warningText}` }],
        jsonContent: result
    };
});
// Register read_graph tool
server.registerTool("listGraph", {
    title: "List Graph",
    description: "Read the entire knowledge graph with all entities, observations, and relations. Use sparingly as it returns all data. Set time=true to include timestamps.",
    inputSchema: {
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)")
    },
 }, async ({ time }) => {
    const graph = await knowledgeGraphManager.listGraph();
    // Explicitly clean all data to match output schema
    const cleanGraph = {
        entities: graph.entities.map(e => ({
            name: e.name,
            entityType: e.entityType,
            definition: e.definition || "",
            definitionSource: e.definitionSource === undefined || e.definitionSource === null ? null : String(e.definitionSource),
            observationIds: e.observationIds || []
        })),
        observations: formatObservations(graph.observations, time),
        relations: graph.relations.map(r => ({
            from: r.from,
            to: r.to,
            relationType: r.relationType
        }))
    };
    
    return {
        content: [{ type: "text", text: JSON.stringify(cleanGraph, null, 2) }],
        jsonContent: cleanGraph
    };
});
// Register search_nodes tool
server.registerTool("searchNode", {
    title: "Search Node",
    description: "Search entities using BM25 with field weighting. Results arrive already sorted by relevance; the internal score is stripped before it reaches you, so position is the only signal. As in readNode, the entity records carry only observationIds — the text lives in the response's top-level observations array. Use legacyGrep=true for traditional keyword matching.",
    inputSchema: {
        query: z.string().describe("The search query to match against entity names, types, definitions, and observation content"),
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)"),
        legacyGrep: z.boolean().optional().default(false).describe("Use traditional keyword matching instead of hybrid search"),
        limit: z.number().optional().default(15).describe("Maximum number of entities to return (default: 15)"),
        maxObservationsPerEntity: z.number().optional().default(5).describe("Maximum observations per entity (default: 5)"),
        totalMultiplier: z.number().optional().default(3).describe("Total output limit multiplier: limit × maxObservationsPerEntity × totalMultiplier (default: 3)"),
        bm25Weight: z.number().optional().default(0.7).describe("Weight for BM25 ranking (0-1, default: 0.7)"),
        minScore: z.number().optional().default(0.1).describe("Minimum relevance score threshold (default: 0.1)")
    },
}, async ({ query, time, legacyGrep, limit, maxObservationsPerEntity, totalMultiplier, bm25Weight, minScore }) => {
    const result = await searchIntegrator.searchNode(query, {
        legacyGrep,
        time,
        limit,
        maxObservationsPerEntity,
        bm25Weight,
        minScore
    });
    // _meta 为内部调试信息，不返回给 LLM
    const { _meta, ...cleanResult } = result;

    // 直接使用 searchIntegrator 返回的结果，已经包含正确的限制
    // - entities: 最多 limit 个
    // - observations: 最多 limit × maxObservationsPerEntity 个
    // - relations: 最多 limit × 2 个
    const limitedResult = {
        entities: cleanResult.entities,
        observations: cleanResult.observations,
        relations: cleanResult.relations
    };

    return {
        content: [{ type: "text", text: JSON.stringify(limitedResult, null, 2) }],
        jsonContent: limitedResult
    };
});
// Register open_nodes tool
server.registerTool("readNode", {
    title: "Read Node",
    description: "Get entities with relations (target entity details inlined) and the full observation text — which sits at the TOP LEVEL of the response, not inside each entity. Each entity carries only observationIds; join it against response.observations yourself. Set time=true to include timestamps.",
    inputSchema: {
        names: z.array(z.string()).describe("An array of entity names to retrieve"),
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)")
    },
}, async ({ names, time }) => {
    const graph = await knowledgeGraphManager.readNode(names);
    const result = {
        entities: graph.entities,
        relations: graph.relations,
        observations: formatObservations(graph.observations, time)
    };
    return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        jsonContent: result
    };
});
// Register updateNode tool
server.registerTool("updateNode", {
    title: "Update Node",
    description: "Update multiple entities and their observations. Shared observations use copy-on-write to preserve other entity references.",
    inputSchema: {
        updates: withArrayFallback(z.array(z.object({
            entityName: z.string().describe("The name of the entity to update"),
            name: z.string().optional().describe("New name for the entity"),
            definition: z.string().optional().describe("New definition for the entity"),
            definitionSource: z.string().optional().describe("Source for the definition"),
            entityType: z.string().optional().describe("New entity type").transform(v => v === undefined ? undefined : formatEntityType(v)),
            observationUpdates: z.array(z.object({
                oldContent: z.string().describe("The observation content to replace"),
                newContent: z.string().describe("The new observation content")
            })).optional().describe("Observation updates - uses copy-on-write if shared")
        })))
    },
}, async ({ updates }) => {
    const results = await knowledgeGraphManager.updateNode(updates);
    const updatedNames = results.map(r => r.entityName).join(', ');
    return {
        content: [{ type: "text", text: `Updated ${results.length} entities: ${updatedNames}` }],
        jsonContent: { results }
    };
});
// Register orphan_observations tool
server.registerTool("getOrphanObservation", {
    title: "Get Orphan Observation",
    description: "Find observations not referenced by any entity. These are safe to permanently delete with recycleObservation.",
    inputSchema: {
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)")
    },
}, async ({ time }) => {
    const orphanObservations = await knowledgeGraphManager.getOrphanObservation();
    const result = formatObservations(orphanObservations, time);
    return {
        content: [{ type: "text", text: JSON.stringify({ orphanObservations: result }, null, 2) }],
        jsonContent: { orphanObservations: result }
    };
});
// Register read_observations tool
server.registerTool("readObservation", {
    title: "Read Observation",
    description: "Get observation details by IDs. Returns content and timestamp.",
    inputSchema: {
        ids: z.array(z.number()).describe("Array of observation IDs to retrieve"),
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)")
    },
}, async ({ ids, time }) => {
    const observations = await knowledgeGraphManager.readObservation(ids);
    
    // Conditionally include createdAt
    const result = observations.map(o => {
        if (!time) return { id: o.id, content: o.content };
        const createdAt = formatTimestamp(o.createdAt)?.value ?? null;
        const updatedAt = formatTimestamp(o.updatedAt)?.value ?? null;
        const base = { id: o.id, content: o.content, createdAt };
        if (updatedAt !== null) base.updatedAt = updatedAt;
        return base;
    });
    
    return {
        content: [{ type: "text", text: JSON.stringify({ observations: result }, null, 2) }],
        jsonContent: { observations: result }
    };
});
// Register update_observations tool (batch)
server.registerTool("updateObservation", {
    title: "Update Observation",
    description: "Batch update observations by ID. Changes propagate to all linked entities. For copy-on-write behavior, use updateNode instead.",
    inputSchema: {
        updates: z.array(z.object({
            observationId: z.number().describe("The ID of the observation to update"),
            newContent: z.string().describe("The new content for the observation")
        })),
        time: z.boolean().optional().default(false).describe("Include observation timestamps (createdAt)")
    },
}, async ({ updates, time }) => {
    // Defensive: ensure updates is an array
    const updateArray = Array.isArray(updates) ? updates : [];
    const results = await knowledgeGraphManager.updateObservation(updateArray);
    
    // Format results to include createdAt conditionally
    const formattedResults = results.map(r => {
        const base = {
            observationId: r.observationId,
            oldContent: r.oldContent,
            newContent: r.newContent,
            linkedEntities: r.linkedEntities
        };
        if (time) {
            base.createdAt = formatTimestamp(r.createdAt)?.value ?? null;
            const updatedAt = formatTimestamp(r.updatedAt)?.value;
            if (updatedAt) base.updatedAt = updatedAt;
        }
        return base;
    });
    
    const updatedIds = formattedResults.map(r => r.observationId).join(', ');
    return {
        content: [{ type: "text", text: `Updated observations: [${updatedIds}]` }],
        jsonContent: { results: formattedResults }
    };
});
// Build entityType directory tree
function buildEntityTree(entities) {
    const tree = {};
    for (const entity of entities) {
        const types = entity.entityType
            ? entity.entityType.split('|').map(t => t.trim()).filter(Boolean)
            : ['/未分类/'];
        for (const type of types) {
            const segments = type.split('/').filter(Boolean);
            if (segments.length === 0) continue;
            let current = tree;
            for (const seg of segments) {
                if (!current[seg]) current[seg] = { _count: 0 };
                current[seg]._count++;
                current = current[seg];
            }
            current[entity.name] = {
                name: entity.name,
                entityType: entity.entityType,
                definition: entity.definition
            };
        }
    }
    return tree;
}

// Register read_nodes tool
server.registerTool("listNode", {
    title: "List Node",
    description: "List all entity names, types, and definitions. Use readNode for detailed observations and relations.",
    inputSchema: {
        tree: z.boolean().optional().default(true).describe("Return entityType directory tree instead of flat node list")
    },
}, async ({ tree }) => {
    const nodes = await knowledgeGraphManager.listNode();
    if (tree) {
        const entityTree = buildEntityTree(nodes);
        return {
            content: [{ type: "text", text: JSON.stringify(entityTree, null, 2) }],
            jsonContent: { tree: entityTree }
        };
    }
    return {
        content: [{ type: "text", text: JSON.stringify(nodes) }],
        jsonContent: { nodes }
    };
});
// Register howWork tool
server.registerTool("howWork", {
    title: "How It Works",
    description: "Get the recommended workflow for using the knowledge graph system.",
    inputSchema: {},
}, async () => {
    const workflow = await knowledgeGraphManager.howWork();
    return {
        content: [{ type: "text", text: workflow }],
        jsonContent: { workflow }
    };
});

// Register analyzeDuplicates tool (optional, enabled via --duplicates flag)
if (process.argv.includes('--duplicates')) {
    server.registerTool("analyzeDuplicates", {
        title: "Analyze Duplicates",
        description: "Analyze duplicate observations, entities, and relations using BM25 mean similarity. Requires --duplicates flag to be available.",
        inputSchema: {
            threshold: z.number().min(0).max(999).optional().default(0.8)
                .describe("Minimum raw BM25 similarity threshold (default: 0.8). Distribution in result uses normalized [0,1] scale for readability."),
            scope: z.enum(["observation", "entity", "relation", "all"]).optional().default("all")
                .describe("Scope of analysis: observation, entity, relation, or all (default: all)"),
            maxPairs: z.number().min(1).max(200).optional().default(50)
                .describe("Maximum pairs to return per scope (default: 50)")
        },
    }, async ({ threshold, scope, maxPairs }) => {
        const result = await searchIntegrator.analyzeDuplicates({ threshold, scope, maxPairs });
        return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            jsonContent: result
        };
    });
}
return server;
}
/**
 * Create and initialize managers (for programmatic use / visualizer)
 * Returns { knowledgeGraphManager, searchIntegrator, memoryDir }
 */
export async function createManagers(options = {}) {
    const memoryPath = options.memoryPath || await ensureMemoryFilePath();
    
    // Ensure the memory directory exists
    const memoryDir = path.dirname(memoryPath);
    try {
        await fs.mkdir(memoryDir, { recursive: true });
    } catch (err) {
        if (err.code !== 'EEXIST' && err.code !== 'EPERM') {
            throw err;
        }
    }
    
    // Initialize git sync if enabled
    if (gitSync.isEnabled()) {
        await gitSync.initRepo(memoryDir);
    }
    
    const knowledgeGraphManager = new KnowledgeGraphManager(memoryPath);
    const searchIntegrator = new SearchIntegrator(knowledgeGraphManager);
    knowledgeGraphManager.searchIntegrator = searchIntegrator;
    
    return { knowledgeGraphManager, searchIntegrator, memoryDir };
}

async function main() {
    // Parse env→args overrides (args > env priority)
    const memoryDirIdx = process.argv.indexOf('--memory-dir');
    if (memoryDirIdx !== -1 && process.argv[memoryDirIdx + 1]) {
        process.env.MEMORY_DIR = process.argv[memoryDirIdx + 1];
    }
    const gitAutoCommitIdx = process.argv.indexOf('--git-autocommit');
    if (gitAutoCommitIdx !== -1) {
        process.env.GITAUTOCOMMIT = 'true';
    }
    const autoGcIdx = process.argv.indexOf('--autogc');
    if (autoGcIdx !== -1) {
        const nextArg = process.argv[autoGcIdx + 1];
        if (nextArg && !nextArg.startsWith('-')) {
            gitSync.gcThreshold = parseInt(nextArg, 10) || 20;
        } else {
            gitSync.gcThreshold = 20;
        }
    }

    // Initialize managers
    const { knowledgeGraphManager: manager, searchIntegrator: si, memoryDir } = await createManagers();
    knowledgeGraphManager = manager;
    searchIntegrator = si;
    
    // Load graph first for stats display
    const graph = await knowledgeGraphManager.loadGraph();
    const entityCount = graph.entities.length;
    const observationCount = graph.observations.length;
    const relationCount = graph.relations.length;
    const lastUpdated = graph._lastModified 
        ? new Date(graph._lastModified).toISOString().replace('T', ' ').substring(0, 19) + ' UTC'
        : 'N/A';
    
    // Build index synchronously first to get size for stats display
    await searchIntegrator.ensureIndex();
    const indexSize = searchIntegrator.getIndexSize();
    const indexSizeStr = indexSize >= 1024 * 1024 
        ? `${(indexSize / (1024 * 1024)).toFixed(2)} MB`
        : indexSize >= 1024 
            ? `${(indexSize / 1024).toFixed(2)} KB`
            : `${indexSize} B`;
    
    const modeIdx = process.argv.indexOf('--mode');
    const mode = modeIdx !== -1 ? process.argv[modeIdx + 1] : 'stdio';
    const portIdx = process.argv.indexOf('--port');
    const port = portIdx !== -1 ? parseInt(process.argv[portIdx + 1]) : 3100;
    const tokenIdx = process.argv.indexOf('--token');
    const token = tokenIdx !== -1 ? process.argv[tokenIdx + 1] : null;
    const startupUtc = new Date().toISOString();
    // Shared session registry across HTTP transports (SSE + Streamable HTTP)
    const transports = {};
    
    // Cleanup lock on exit
    const cleanup = async () => {
        await knowledgeGraphManager.close();
    };
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(sig, async () => {
            for (const sessionId of Object.keys(transports)) {
                try {
                    await transports[sessionId].close();
                } catch {}
            }
            await cleanup();
            process.exit(0);
        });
    }
    // Sync cleanup for process.on('exit') which can't handle async
    process.on('exit', () => {
        const lockDir = knowledgeGraphManager?.lockDir;
        const infoPath = path.join(lockDir || '', 'info');
        try {
            if (existsSync(infoPath)) {
                const info = JSON.parse(readFileSync(infoPath, 'utf-8'));
                if (info.pid === process.pid) {
                    unlinkSync(infoPath);
                    rmdirSync(lockDir);
                }
            }
        } catch {}
    });

    function checkToken(req, res) {
        if (!token) return true;
        const queryToken = req.query.token;
        const authHeader = req.headers['authorization'];
        const headerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
        if (queryToken === token || headerToken === token) return true;
        res.status(401).end('Unauthorized');
        return false;
    }
    
    if (mode === 'sse' || mode === 'http' || mode === 'both') {
        const app = express();
        // Shared JSON body parser for both transports (4MB limit, matches SSE raw-body limit)
        app.use(express.json({ limit: '4mb' }));

        // Legacy HTTP+SSE transport (deprecated by the MCP spec, kept for old clients)
        if (mode === 'sse' || mode === 'both') {
            app.get('/sse', async (req, res) => {
                if (!checkToken(req, res)) return;
                const endpoint = token ? `/message?token=${token}` : '/message';
                const transport = new SSEServerTransport(endpoint, res);
                transports[transport.sessionId] = transport;
                res.on('close', () => { delete transports[transport.sessionId]; });
                const sseServer = createMemfsServer();
                await sseServer.connect(transport);
            });
            app.post('/message', async (req, res) => {
                if (!checkToken(req, res)) return;
                const sessionId = req.query.sessionId;
                const transport = transports[sessionId];
                if (transport instanceof SSEServerTransport) {
                    await transport.handlePostMessage(req, res, req.body);
                } else {
                    res.status(404).end('Session not found');
                }
            });
        }

        // Streamable HTTP transport (GET/POST/DELETE on a single endpoint)
        if (mode === 'http' || mode === 'both') {
            app.all('/mcp', async (req, res) => {
                if (!checkToken(req, res)) return;
                try {
                    const sessionId = req.headers['mcp-session-id'];
                    let transport = sessionId ? transports[sessionId] : undefined;
                    if (transport && !(transport instanceof StreamableHTTPServerTransport)) {
                        res.status(400).json({
                            jsonrpc: '2.0',
                            error: {
                                code: -32000,
                                message: 'Bad Request: Session exists but uses a different transport protocol'
                            },
                            id: null
                        });
                        return;
                    }
                    if (!transport && req.method === 'POST' && isInitializeRequest(req.body)) {
                        transport = new StreamableHTTPServerTransport({
                            sessionIdGenerator: () => randomUUID(),
                            // sessionId is only generated while handling the initialize
                            // request, so register the session from this callback
                            onsessioninitialized: (sid) => {
                                transports[sid] = transport;
                            },
                        });
                        transport.onclose = () => {
                            const sid = transport.sessionId;
                            if (sid && transports[sid] === transport) {
                                delete transports[sid];
                            }
                        };
                        const httpServer = createMemfsServer();
                        await httpServer.connect(transport);
                    }
                    if (!transport) {
                        res.status(400).json({
                            jsonrpc: '2.0',
                            error: {
                                code: -32000,
                                message: 'Bad Request: No valid session ID provided'
                            },
                            id: null
                        });
                        return;
                    }
                    await transport.handleRequest(req, res, req.body);
                } catch (error) {
                    console.error('[MCP Server] Streamable HTTP error:', error);
                    if (!res.headersSent) {
                        res.status(500).json({
                            jsonrpc: '2.0',
                            error: {
                                code: -32603,
                                message: 'Internal server error'
                            },
                            id: null
                        });
                    }
                }
            });
        }

        app.listen(port);
        const modeLabel = mode === 'both'
            ? 'SSE + Streamable HTTP'
            : mode === 'http'
                ? 'Streamable HTTP'
                : 'SSE';
        const authMsg = token ? `, token auth enabled` : ', no auth';
        console.error(`[MCP Server] MemFS v${VERSION} running on ${modeLabel} :${port}${authMsg}`);
    } else {
        const transport = new StdioServerTransport();
        await server.connect(transport);
        console.error(`[MCP Server] MemFS v${VERSION} running on stdio`);
    }
    
    console.error(`[Stats] ${entityCount} entities | ${observationCount} observations | ${relationCount} relations | last updated ${lastUpdated} | over startup at [utc:${startupUtc}]`);
    console.error(`[Stats] Index size: ${indexSizeStr}`);
    console.error(`[MCP Server] Memory directory: ${memoryDir}`);
    if (gitSync.gcThreshold > 0) {
        console.error(
            `[Git] Auto-GC check every ${gitSync.gcThreshold} commits (git packs on gc.auto)`);
    }
}

// Exports for testing
export { server, consoleBuffer, gitSync };
export function __setTestGlobals(km, si) {
    knowledgeGraphManager = km;
    searchIntegrator = si;
}

// Only run main() when this is the entry point
// Normalize: handle both "node dir/" and "node dir/index.js"
const selfPath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const isEntry = entryPath && (
    selfPath === entryPath || 
    selfPath === path.join(entryPath, 'index.js')
);
if (isEntry) {
    main().catch((error) => {
        console.error("Fatal error in main():", error);
        process.exit(1);
    });
}