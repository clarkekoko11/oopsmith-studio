// Which tool calls an agent may make on its own, and which ones the app asks you about first.
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import type { AgentId } from '../shared/types';

export type Decision = { kind: 'allow' } | { kind: 'ask'; why: string } | { kind: 'deny'; why: string };

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'ToolSearch']);
const FILE_WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

// One command (after splitting on && ; |) that agents may run without asking.
// Every desk works only inside the toolkit, so routine file work there (copy, move, small checks, waiting for
// another team's git job) runs on its own; paths outside the toolkit are checked separately (see pathsOk).
const PY = String.raw`(?:"?[\w:./\\ -]*?(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?"?)(?:\s+-(?:[uBIEsSO]+|X\s*\S+|3(?:\.\d+)?))*`;
const TOOL = String.raw`(?:\.[\\/])?tools[\\/](?:shorts|voiceover|transcribe|make_captions|sheet)\.py`;
const REMOTION = String.raw`(?:npx(?:\.cmd)?\s+(?:--yes\s+)?remotion|[\w./\\-]*remotion(?:\.cmd)?)`;
const SAFE_COMMANDS: RegExp[] = [
  new RegExp(String.raw`^${PY}\s+${TOOL}(\s|$)`, 'i'),
  // short inline checks (read a manifest, count backlog cards, wait a few seconds)
  new RegExp(String.raw`^${PY}\s+-c\s`, 'i'),
  /^ffmpeg(\.exe)?\s/i,
  /^ffprobe(\.exe)?\s/i,
  /^git\s+(status|diff|log|show|add|commit|pull|rev-parse|branch|remote|fetch|ls-files)(\s|$)/,
  /^git\s+stash\s+list(\s|$)/,
  /^git\s+push(\s+origin(\s+[\w./-]+)?)?$/, // plain push to your toolkit repo only
  /^(ls|dir|pwd|cat|type|head|tail|wc|mkdir|echo|printf|cp|mv|touch|rm|grep|egrep|find|sort|uniq|diff|cut|tr|sed|basename|dirname|du|stat|file|which|where|date|true|false|realpath|md5sum|sha1sum)(\s|$)/,
  /^(sleep|timeout)\s+\d+(\.\d+)?s?$/,
  /^node(\.exe)?\s+--check\s/i,
  /^(Get-Content|Get-ChildItem|Get-Item|Get-Location|Test-Path|Resolve-Path|Select-Object|Select-String|Measure-Object|Sort-Object|Out-String|Write-Output|Write-Host|Copy-Item|Move-Item|Rename-Item|Remove-Item|Start-Sleep)(\s|$)/i,
  /^New-Item\s+(-ItemType\s+Directory|-Type\s+Directory)/i,
];

// The Editor also runs the toolkit's own builders and scripts (including set builders it writes itself,
// which stay inside the toolkit repo): python tools|blender|audio/*.py and node tools/*.mjs. Never the render worker:
// the app renders the final video.
const EDITOR_COMMANDS: RegExp[] = [
  new RegExp(String.raw`^${PY}\s+(?:\.[\\/])?(?:tools|blender|audio)[\\/](?![\w.\\/-]*render_worker)[\w.\\/-]+\.py(\s|$)`, 'i'),
  /^node(\.exe)?\s+(?:\.[\\/])?tools[\\/][\w.-]+\.m?js(\s|$)/i,
];
// Editor and Reviewer: single-frame checks with Remotion (not the full render, which is the app's job)
const STILL_COMMANDS: RegExp[] = [
  new RegExp(String.raw`^${REMOTION}\s+(still|compositions)\s`, 'i'),
];

/** Things that look safe by name but aren't. */
function risky(part: string): boolean {
  if (/^rm\s/.test(part) && /\s-[a-z]*r/i.test(part)) return true;                    // recursive delete
  if (/^Remove-Item\b/i.test(part) && /-Recurse/i.test(part)) return true;
  if (/^find\s/.test(part) && /\s-(delete|exec|execdir|ok|fprint)/.test(part)) return true;
  if (/^git\s+add\b/.test(part) && /\s(-A|--all|\.|\*|:\/)(\s|$)/.test(part)) return true;  // would stage other teams' work
  return false;
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
/**
 * Absolute paths a command mentions must be inside the toolkit or one of the extra folders (the render output
 * folder, the weekly folders, the temp folder). Covers C:\…, C:/…, Git Bash's /c/…, /tmp and ~.
 */
export function pathsOk(part: string, roots: string[]): boolean {
  const gitBash = (p: string) => p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
  const ok = roots.filter(Boolean).map((r) => norm(gitBash(r.replace(/\\/g, '/'))));
  const START = String.raw`(?:[a-zA-Z]:[\\/]|\/(?:[a-zA-Z]\/|tmp\b|home\b|Users\b|etc\b|mnt\b|var\b|root\b|proc\b)|~[\\/])`;
  // quoted paths may hold spaces ("…\Week 02 (Nov 30 - Dec 6)\…"); unquoted ones end at a space
  const quoted = new RegExp(String.raw`(["'])(${START}[^"']*)\1`, 'g');
  const found = [...part.matchAll(quoted)].map((m) => m[2]);
  const rest = part.replace(quoted, ' ');
  const re = new RegExp(String.raw`(?:^|[\s'"(=,])(${START}[^\s'"),;]*)`, 'g');
  for (const m of rest.matchAll(re)) found.push(m[1]);
  for (let p of found) {
    if (/^\/dev\/null/i.test(p)) continue;
    p = gitBash(p.replace(/^~(?=[\\/])/, homedir()).replace(/\\/g, '/'));
    if (/^\/tmp(\/|$)/.test(p)) continue;                                                // Git Bash's temp folder
    const n = norm(p);
    if (!ok.some((r) => n === r || n.startsWith(r + '/'))) return false;
  }
  return true;
}

export interface DecideOpts {
  /** folders outside the toolkit that commands may still use (render output, weekly folders, temp) */
  extraRoots?: string[];
  /** the app is rendering on the graphics card right now */
  rendering?: boolean;
}

/** Split a shell line on && || ; | — but not inside quotes. */
export function splitCommand(cmd: string): string[] {
  const parts: string[] = [];
  let cur = '', q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { if (c === q && cmd[i - 1] !== '\\') q = null; cur += c; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') { parts.push(cur); cur = ''; i++; continue; }
    if (c === ';' || (c === '|' && cmd[i + 1] !== '|')) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim().replace(/(\s+(\d|\*)?>&\d|\s+(\d|\*)?>>?\s*(\/dev\/null|\$null|nul|(?![a-zA-Z]:)(?!\S*\.\.)[\w.][\w./\\-]*))+$/i, '').trim()).filter(Boolean);
}

/** Text outside quotes (to look for command substitution that would really run). */
function unquotedAndDouble(cmd: string): string {
  // single-quoted text is literal in bash; double-quoted text still runs $( ) and backticks
  return cmd.replace(/'[^']*'/g, "''");
}

const NEVER: [RegExp, string][] = [
  [/GEMINI_API_KEY|ANTHROPIC_API_KEY|Env:|Get-ChildItem\s+env|\bprintenv\b|^\s*(env|set)\s*$/i, 'Commands may not read or print API keys.'],
  [/\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\brmdir\s+\/s|\bdel\s+\/[sq]|Remove-Item\b.*-Recurse/i, 'Recursive deletes are blocked.'],
  [/\b(os\.environ|getenv|process\.env)\b/, 'Commands may not read environment variables (they hold API keys).'],
  [/git\s+push\b.*(--force|-f\b)/, 'Force-pushing is blocked.'],
  [/\b(curl|wget|Invoke-WebRequest)\b.*\|\s*(sh|bash|powershell|iex)/i, 'Running downloaded scripts is blocked.'],
  [new RegExp(String.raw`(?:^|[;&|(]\s*|cd\s+\S+\s*&&\s*)${REMOTION}\s+render\b|render_worker\.py`, 'i'),
    'The app renders the final video on the graphics card (one Short at a time, for every team). Mark the Short ready_to_render with tools/shorts.py instead. For a quick look at one frame, use `remotion still`.'],
];

export function inside(root: string, p: string): boolean {
  if (!root) return false;
  const full = isAbsolute(p) ? p : resolve(root, p);
  const rel = relative(resolve(root), full);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function decide(tool: string, input: Record<string, unknown>, root: string, role: AgentId = 'script-writer', opts: DecideOpts = {}): Decision {
  if (READ_ONLY.has(tool)) return { kind: 'allow' };

  if (FILE_WRITERS.has(tool)) {
    const p = String(input.file_path ?? input.notebook_path ?? '');
    if (p && inside(root, p)) return { kind: 'allow' };
    return { kind: 'ask', why: `Write to a file outside the toolkit folder: ${p}` };
  }

  // On Windows, Claude Code may run commands with its PowerShell tool instead of Bash: same rules.
  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(input.command ?? '').trim();
    for (const [re, why] of NEVER) if (re.test(cmd)) return { kind: 'deny', why };
    // a Remotion still check while the app renders on the graphics card would fight the render for it
    if (opts.rendering && /remotion/i.test(cmd)) {
      return { kind: 'deny', why: 'The app is rendering a Short on the graphics card right now. Wait a minute (`sleep 60`) and try the still check again.' };
    }
    const toolkitDir = (p: string) => inside(root, p.replace(/^["']|["']$/g, '').replace(/^\/([a-zA-Z])\//, '$1:/'));
    const parts = splitCommand(cmd).filter((part) => {
      // "cd <toolkit or a folder inside it>" is harmless: drop it before checking the rest
      const m = part.match(/^(?:cd|Set-Location|sl|pushd)\s+(?:\/d\s+|-Path\s+|-LiteralPath\s+)?["']?(.+?)["']?$/i);
      return !(m && toolkitDir(m[1]));
    }).map((part) => {
      // git -C <toolkit> … is the same as git … in the toolkit
      const g = part.match(/^git\s+-C\s+("[^"]+"|'[^']+'|\S+)\s+(.*)$/);
      return g && toolkitDir(g[1]) ? `git ${g[2]}` : part;
    });
    const subst = /\$\(|`/.test(unquotedAndDouble(cmd));
    // harmless environment prefixes, e.g. PYTHONIOENCODING=utf-8 python tools/…
    // also PowerShell's call operator: & python …  /  & "C:\…\python.exe" …
    const bare = (p: string) => p.replace(/^&\s+/, '').replace(/^(?:(?:PYTHONIOENCODING|PYTHONUTF8)=\S+\s+)+/, '');
    const allowed = role === 'editor' ? SAFE_COMMANDS.concat(EDITOR_COMMANDS, STILL_COMMANDS)
      : role === 'reviewer' ? SAFE_COMMANDS.concat(STILL_COMMANDS) : SAFE_COMMANDS;
    // any redirect left after the safe ones (to the toolkit, /dev/null, 2>&1) were removed points elsewhere
    const strayRedirect = (part: string) => /[<>]/.test(part.replace(/"[^"]*"|'[^']*'/g, ''));
    const roots = [root, tmpdir(), ...(opts.extraRoots ?? [])];
    const ok = parts.length > 0 && parts.every((part) => {
      const b = bare(part);
      return !/\.\.[\\/]/.test(part) && !strayRedirect(part) && !risky(b) && pathsOk(b, roots) && allowed.some((re) => re.test(b));
    });
    if (ok && !subst) return { kind: 'allow' };
    return { kind: 'ask', why: `Run a command: ${cmd}` };
  }

  return { kind: 'ask', why: `Use the ${tool} tool` };
}

/** One readable line for the chat, e.g. "Searching the web: Gimli Glider 1983". */
export function describeTool(tool: string, input: Record<string, unknown>, root: string): string {
  const short = (s: unknown, n = 90) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  const rel = (p: unknown) => {
    const s = String(p ?? '');
    return root && inside(root, s) ? relative(root, resolve(root, s)) || '.' : s;
  };
  switch (tool) {
    case 'WebSearch': return `Searching the web: ${short(input.query)}`;
    case 'WebFetch': return `Reading ${short(input.url, 70)}`;
    case 'Read': return `Reading ${rel(input.file_path)}`;
    case 'Write': return `Writing ${rel(input.file_path)}`;
    case 'Edit': case 'MultiEdit': return `Editing ${rel(input.file_path)}`;
    case 'Glob': return `Looking for files: ${short(input.pattern)}`;
    case 'Grep': return `Searching files for: ${short(input.pattern)}`;
    case 'Bash': case 'PowerShell': return `Running: ${short(input.command)}`;
    case 'TodoWrite': return 'Updating its to-do list';
    default: return `Using ${tool}`;
  }
}
