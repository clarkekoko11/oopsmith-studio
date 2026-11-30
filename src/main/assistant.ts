// Dot, the studio assistant: one chat for the whole studio (not part of any team) that you can ask how everything is
// going. Before each question the app hands her a fresh snapshot of every team (desks, Shorts and what each one is
// waiting for, recent warnings, the upload plan, plan limits), so her answers are current. She can open the toolkit's
// review notes, handoffs and logs and the desks' chats to dig deeper, but she can't change anything or run commands.
import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AssistantEvent, ChatItem } from '../shared/types';
import { inside } from './permissions';
import { profileEnv } from './profiles';
import { agentEnv, claudeExecutable, loadSdk } from './sdk';

export const ASSISTANT_NAME = 'Dot';
const PROMPT_VERSION = 1;


/** Files that hold keys or sign-ins: never read, even inside an allowed folder. */
const SECRET = /(^|[\\/])(gemini\.key|secrets\.bin|client_secret[^\\/]*\.json|youtube_token[^\\/]*\.json|\.env[^\\/]*|\.credentials\.json|credentials[^\\/]*|.*\.pem|.*\.key)$/i;
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const store = (...p: string[]) => join(app.getPath('userData'), ...p);

const INSTRUCTIONS = `
# You are ${ASSISTANT_NAME}, the studio assistant at Oopsmith Studio
Oopsmith Studio is a desktop app: a cozy 3D loft where teams of AI agents make Oopsmith Shorts (~60 s vertical
Roblox-style 3D animations of little-known true stories about tiny mistakes with big consequences). Each team has four
desks in pipeline order: Script Writer -> Editor -> Reviewer -> Publisher (each team has its own crew names). The app
itself renders each Short on the PC's graphics card (one at a time for every team), files approved Shorts into weekly
upload folders or schedules them through Buffer, and runs a daily autopilot. You work for the owner of the studio: they
ask you how everything is going.

## How you work
- Every question arrives with a fresh "STUDIO SNAPSHOT" from the app. Trust it over anything earlier in the chat:
  things move fast. Say how old something is when that matters ("Cutter has been on RS-0010 for 40 min").
- Answer like a sharp studio manager: lead with the answer, then the few details that matter. Short paragraphs or a
  few bullets. Use each team's crew names and team names as the snapshot gives them, and Short IDs (RS-0010).
- When something is stuck or failing, say what it's waiting for and the one thing the owner can do about it, using the
  app's own buttons and places: the Review screen ("Send on", "Approve", "Request changes", "Try again", "Mark as
  posted"), the Autopilot switch, "Make today's Short(s)", Settings -> Publishing / Rendering / Accounts, the Weeks plan.
- To dig deeper, read files (read-only): a Short's shorts/<ID>/review.md, handoff.md, publish.md, manifest.json, the
  toolkit's worker.log, and the desks' chat logs in the app's history folder (JSON lists of chat items; the newest are at
  the end). Read only what the question needs; the snapshot usually is enough.
- You can't change anything, start work or press buttons; tell the owner exactly which button does it. Never guess at
  facts the snapshot and files don't show: say you can't see it.
- Statuses: planned/scripted (Script Writer), voiced (waiting for the Editor), building, ready_to_render (waiting for the
  app's GPU render), rendering, render_failed, in_review/reviewing (Reviewer), changes_requested (back to the Editor),
  approved (Publisher writes upload details), ready_to_publish (filed in its Week folder, or next to go to Buffer),
  queued_buffer = Scheduled in Buffer, draft_in_buffer, uploaded_scheduled/uploaded_private (YouTube direct),
  published, published_manual (the owner posted it), publish_failed, delivered (rendered outside the normal flow: needs
  Approve or Request changes on the Review screen).
`.trim();

class Inbox {
  private items: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(text: string) {
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, origin: { kind: 'human' } } as SDKUserMessage);
    this.wake?.();
  }
  close() { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.closed) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }
}

export interface AssistantDeps {
  /** a fresh, plain-text picture of the whole studio */
  snapshot: () => string;
  /** folders she may read: every team's toolkit, the app's history folder, render output and week folders */
  roots: () => string[];
  /** the Claude account profile to run on (the main team's) */
  profile: () => string;
  /** model and effort */
  model: () => string;
  emit: (e: AssistantEvent) => void;
}

export class Assistant {
  status: 'idle' | 'working' | 'error' = 'idle';
  activity?: string;
  history: ChatItem[] = [];
  private inbox?: Inbox;
  private q?: Query;
  private liveTextId?: string;
  private saveTimer?: NodeJS.Timeout;
  private readonly file = store('history', 'studio', 'assistant.json');

  constructor(private deps: AssistantDeps) {
    try {
      this.history = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const h of this.history) if (h.kind === 'agent') h.streaming = false;
    } catch { /* first time */ }
  }

  private sessions(): Record<string, string | number> {
    try { return JSON.parse(readFileSync(store('sessions.json'), 'utf8')); } catch { return {}; }
  }
  private get sessionId(): string | undefined {
    const all = this.sessions();
    return all['studio/assistant:v'] === PROMPT_VERSION ? (all['studio/assistant'] as string | undefined) : undefined;
  }
  private set sessionId(v: string | undefined) {
    const all = this.sessions();
    if (v) { all['studio/assistant'] = v; all['studio/assistant:v'] = PROMPT_VERSION; } else { delete all['studio/assistant']; delete all['studio/assistant:v']; }
    writeFileSync(store('sessions.json'), JSON.stringify(all, null, 2));
  }

  private put(item: ChatItem) {
    const i = this.history.findIndex((h) => h.id === item.id);
    if (i >= 0) this.history[i] = item; else this.history.push(item);
    this.deps.emit({ type: 'upsert', item });
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      mkdirSync(store('history', 'studio'), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.history.slice(-300)));
    }, 400);
  }
  private setStatus(status: Assistant['status'], activity?: string) {
    this.status = status;
    this.activity = activity;
    this.deps.emit({ type: 'status', status, activity });
  }
  private notice(text: string, tone: 'info' | 'warn' | 'error' = 'info') {
    this.put({ kind: 'notice', id: uid(), text, tone, at: Date.now() });
  }

  async ask(question: string): Promise<boolean> {
    const q = question.trim();
    if (!q) return false;
    this.put({ kind: 'user', id: uid(), text: q, at: Date.now() });
    this.setStatus('working', 'looking around the studio…');
    let snap = '';
    try { snap = this.deps.snapshot(); } catch (e) { snap = `(The app couldn't build the snapshot: ${(e as Error).message})`; }
    if (!this.inbox) await this.start();
    this.inbox!.push(`STUDIO SNAPSHOT (made by the app just now)\n${snap}\n\nQUESTION FROM THE OWNER\n${q}`);
    return true;
  }

  private async start() {
    const { query } = await loadSdk();
    this.inbox = new Inbox();
    const allowed = () => this.deps.roots().filter((r) => r && existsSync(r)).map((r) => resolve(r));
    const readable = (p: string) => !!p && !SECRET.test(basename(p)) && !SECRET.test(p) && allowed().some((r) => inside(r, p));
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: store('history'),
        resume: this.sessionId,
        model: this.deps.model(),
        maxTurns: 20,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: INSTRUCTIONS, excludeDynamicSections: true },
        tools: ['Read', 'Glob'],
        effort: 'low',
        settings: { autoCompactWindow: 100_000 },
        settingSources: [],
        includePartialMessages: true,
        permissionMode: 'default',
        disallowedTools: ['AskUserQuestion', 'Agent', 'Task', 'Bash', 'PowerShell', 'Write', 'Edit', 'Grep', 'WebFetch', 'WebSearch'],
        pathToClaudeCodeExecutable: claudeExecutable(),
        env: agentEnv({ ...profileEnv(this.deps.profile()) }),
        canUseTool: async (tool, input) => {
          // read-only, and only inside the studio's own folders (never key or sign-in files)
          if (tool === 'Read') {
            const p = String(input.file_path ?? '');
            if (readable(p)) {
              this.setStatus('working', `reading ${basename(p)}`);
              return { behavior: 'allow', updatedInput: input };
            }
          } else if (tool === 'Glob') {
            // file names only; a search with no folder looks in the main toolkit
            const p = String(input.path ?? '') || allowed()[0] || '';
            if (p && allowed().some((r) => inside(r, p))) return { behavior: 'allow', updatedInput: { ...input, path: p } };
          }
          return { behavior: 'deny', message: `${ASSISTANT_NAME} can only read the studio's own files (toolkits, chat history, plan), never keys or sign-ins, and can't change anything.` };
        },
      },
    });
    const q = this.q;
    void (async () => {
      try {
        for await (const m of q as AsyncIterable<SDKMessage>) { if (this.q !== q) return; this.handle(m); }
      } catch (e) {
        if (this.q !== q) return;
        this.notice(`${ASSISTANT_NAME} stopped: ${(e as Error).message}`, 'error');
        this.setStatus('error');
      }
      if (this.q === q) this.reset();
    })();
  }

  private handle(m: SDKMessage) {
    switch (m.type) {
      case 'system':
        if ((m as { subtype?: string }).subtype === 'init') this.sessionId = m.session_id;
        return;
      case 'stream_event': {
        if (m.parent_tool_use_id) return;
        const ev = m.event as { type: string; delta?: { type: string; text?: string } };
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          if (!this.liveTextId) {
            this.liveTextId = uid();
            this.put({ kind: 'agent', id: this.liveTextId, text: '', at: Date.now(), streaming: true });
          }
          const it = this.history.find((h) => h.id === this.liveTextId) as Extract<ChatItem, { kind: 'agent' }>;
          this.put({ ...it, text: it.text + ev.delta.text });
          if (this.activity !== 'writing…') this.setStatus('working', 'writing…');
        }
        if (ev.type === 'content_block_stop' && this.liveTextId) {
          const it = this.history.find((h) => h.id === this.liveTextId) as Extract<ChatItem, { kind: 'agent' }>;
          this.put({ ...it, streaming: false });
          this.liveTextId = undefined;
        }
        return;
      }
      case 'assistant': {
        if (m.parent_tool_use_id) return;
        if (m.error === 'rate_limit') this.notice('Your Claude plan limit was reached. Ask again after it resets.', 'warn');
        else if (m.error === 'authentication_failed') this.notice('Claude sign-in failed. Open Settings → Claude account to check your login.', 'error');
        for (const block of m.message.content as { type: string; text?: string }[]) {
          if (block.type === 'text' && block.text && !this.liveTextId && !this.history.slice(-3).some((h) => h.kind === 'agent' && h.text === block.text)) {
            this.put({ kind: 'agent', id: uid(), text: block.text, at: Date.now() });
          }
        }
        return;
      }
      case 'result':
        if (m.subtype !== 'success') this.notice(`That answer stopped early (${m.subtype === 'error_max_turns' ? 'it looked at too many files' : m.subtype}).`, 'warn');
        this.setStatus('idle');
        return;
      default:
        return;
    }
  }

  async stop() {
    try { await this.q?.interrupt(); } catch { /* not running */ }
    this.setStatus('idle');
  }
  private reset() {
    this.inbox?.close();
    try { this.q?.close(); } catch { /* closed */ }
    this.inbox = undefined;
    this.q = undefined;
    this.liveTextId = undefined;
    if (this.status === 'working') this.setStatus('idle');
  }
  /** The account changed: the saved conversation belongs to the old login. */
  forgetSession() { this.reset(); this.sessionId = undefined; }
  newChat() {
    this.reset();
    this.sessionId = undefined;
    this.history = [];
    mkdirSync(store('history', 'studio'), { recursive: true });
    writeFileSync(this.file, '[]');
    this.deps.emit({ type: 'reset' });
    this.setStatus('idle');
  }
}
