'use strict';
// The only place that knows how the LLM is invoked: Claude Code CLI in headless mode.
// To swap the engine later, replace runClaude() and keep its contract.
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const MAX_STDOUT = 24 * 1024 * 1024;   // hard cap on what we read from the child
const KEEP_CLAUDE_ENV = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH']);
// App secrets the child never needs. ANTHROPIC_AUTH_TOKEN (bearer/proxy auth) never passes.
const DROP_ENV = new Set(['APP_PASSWORD', 'LASTFM_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
const ALLOWED_TOOLS = new Set(['WebSearch', 'WebFetch']);

// Env for the child: everything describing a parent Claude Code session is removed
// (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT, ...), only auth/config variables are kept.
// Auth: exactly one identity reaches the CLI. ANTHROPIC_API_KEY (Console credits) wins when set and the
// subscription token is dropped; otherwise CLAUDE_CODE_OAUTH_TOKEN passes as before.
function childEnv(src = process.env) {
  const out = {};
  const hasApiKey = Object.keys(src).some((k) => k.toUpperCase() === 'ANTHROPIC_API_KEY' && src[k]);
  for (const [k, v] of Object.entries(src)) {
    const K = k.toUpperCase();
    if (DROP_ENV.has(K)) continue;
    if (K === 'ANTHROPIC_API_KEY' && !v) continue;
    if (K === 'CLAUDE_CODE_OAUTH_TOKEN' && hasApiKey) continue;
    if ((K === 'CLAUDECODE' || K.startsWith('CLAUDE_')) && !KEEP_CLAUDE_ENV.has(K)) continue;
    out[k] = v;
  }
  return out;
}

// The CLI expands '@<path>' mentions in prompts into file contents even without tools. Prompts carry untrusted text
// (catalogue titles, web-derived notes) and the child's environment holds an OAuth token, so no '@' may ever reach it:
// every U+0040 becomes the full-width U+FF20.
const noMentions = (s) => String(s == null ? '' : s).replace(/@/g, '＠');

const EFFORT_RE = /^(?:low|medium|high|xhigh|max)$/;
function buildArgs({ system, tools, schema, model, effort }) {
  const list = (tools || []).filter((t) => ALLOWED_TOOLS.has(t));
  const args = [
    '-p', '--restricted', '--strict-mcp-config', '--disable-slash-commands',
    '--permission-prompts', 'none', '--no-session-persistence',
    '--model', model, '--output-format', 'stream-json', '--verbose',
    '--tools', list.join(','),
  ];
  if (list.length) args.push('--allowedTools', list.join(','));
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  if (typeof effort === 'string' && EFFORT_RE.test(effort)) args.push('--effort', effort);
  args.push('--system-prompt', noMentions(system));
  return args;
}

function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      k.on('error', () => { try { child.kill(); } catch { /* gone */ } });
    } catch { try { child.kill(); } catch { /* gone */ } }
  } else {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
}

const live = new Set();
function killAll() { for (const c of live) killTree(c); }

// Short, safe description of a stream event for progress display (text is untrusted: plain strings only).
function describeEvent(ev) {
  if (!ev || ev.type !== 'assistant' || !ev.message || !Array.isArray(ev.message.content)) return null;
  for (const part of ev.message.content) {
    if (part && part.type === 'tool_use' && part.input && typeof part.input === 'object') {
      if (part.name === 'WebSearch' && typeof part.input.query === 'string') return { tool: 'search', text: part.input.query.slice(0, 160) };
      if (part.name === 'WebFetch' && typeof part.input.url === 'string') {
        let host = '';
        try { host = new URL(part.input.url).hostname; } catch { /* ignore */ }
        return { tool: 'fetch', text: host.slice(0, 100) };
      }
    }
  }
  return null;
}

/**
 * Runs one headless Claude call.
 * @param {object} o
 * @param {string} o.system     static system prompt (passed as an argument, never contains untrusted text)
 * @param {string} o.prompt     user prompt, written to stdin
 * @param {string[]} [o.tools]  subset of WebSearch / WebFetch; empty = no tools
 * @param {object} [o.schema]   JSON schema for structured output
 * @param {string} o.model
 * @param {string} [o.effort]   optional --effort level (low, medium, high, xhigh, max)
 * @param {number} o.timeoutMs  hard limit; the child is killed when it elapses
 * @param {(e:{tool:string,text:string})=>void} [o.onEvent]
 * @returns {Promise<{text:string, structured:any, usage:object, costUsd:number, durationMs:number, turns:number, denials:number}>}
 */
async function runClaude({ system, prompt, tools = [], schema = null, model, effort, timeoutMs, onEvent, bin }) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-claude-'));
  const t0 = Date.now();
  try {
    return await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(bin || process.env.CLAUDE_BIN || 'claude', buildArgs({ system, tools, schema, model, effort }), {
          cwd, env: childEnv(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (e) { reject(new Error('claude başlatılamadı: ' + e.message)); return; }
      live.add(child);
      let buf = '', total = 0, stderr = '', result = null, settled = false, timedOut = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true; clearTimeout(timer); live.delete(child);
        if (err) reject(err); else resolve(val);
      };
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
      const onLine = (line) => {
        if (!line.trim()) return;
        let ev;
        try { ev = JSON.parse(line); } catch { return; }
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'result') { result = ev; return; }
        if (onEvent) { const d = describeEvent(ev); if (d) { try { onEvent(d); } catch { /* listener errors are not ours */ } } }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_STDOUT) { killTree(child); return; }
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { if (stderr.length < 4000) stderr += c; });
      child.on('error', (e) => finish(new Error('claude çalıştırılamadı: ' + e.message)));
      child.on('close', (code) => {
        if (buf) onLine(buf);
        if (timedOut) return finish(new Error('zaman aşımı (' + Math.round(timeoutMs / 1000) + ' sn)'));
        if (total > MAX_STDOUT) return finish(new Error('çıktı çok büyük'));
        if (!result) return finish(new Error('claude sonuç döndürmedi (çıkış kodu ' + code + '): ' + stderr.slice(0, 300)));
        const u = result.usage && typeof result.usage === 'object' ? result.usage : {};
        const num = (v) => (Number.isFinite(v) ? v : 0);
        const out = {
          text: typeof result.result === 'string' ? result.result : '',
          structured: result.structured_output !== undefined ? result.structured_output : null,
          usage: {
            input: num(u.input_tokens), output: num(u.output_tokens),
            cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens),
          },
          costUsd: num(result.total_cost_usd),
          durationMs: Date.now() - t0,
          turns: num(result.num_turns),
          denials: Array.isArray(result.permission_denials) ? result.permission_denials.length : 0,
        };
        if (result.is_error) {
          const e = new Error('claude hata döndürdü: ' + String(result.result || result.subtype || '').slice(0, 300));
          e.partial = out;
          return finish(e);
        }
        finish(null, out);
      });
      child.stdin.on('error', () => { /* child died early; the close handler reports it */ });
      child.stdin.end(noMentions(prompt));
    });
  } finally {
    fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { runClaude, childEnv, buildArgs, describeEvent, killAll, noMentions };
