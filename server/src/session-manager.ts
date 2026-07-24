import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConversationMessage, TaskType } from './types.js';

export interface SessionRow {
  id: string;
  title: string;
  task_type: TaskType;
  created_at: number;
  updated_at: number;
}

const DB_PATH =
  process.env.DB_PATH ?? join(process.cwd(), 'data', 'agents.db');

class SessionManager {
  private db: DatabaseSync;

  constructor() {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    this.db = new DatabaseSync(DB_PATH);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.init();
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        task_type TEXT NOT NULL DEFAULT 'goal',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        agent_id TEXT,
        content TEXT NOT NULL,
        depth INTEGER NOT NULL DEFAULT 0,
        parent_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS agent_states (
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        claude_session_id TEXT,
        PRIMARY KEY (session_id, agent_id)
      );
    `);
  }

  createSession(title = '新会话'): SessionRow {
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        'INSERT INTO sessions (id, title, task_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, title, 'goal', now, now);
    return { id, title, task_type: 'goal', created_at: now, updated_at: now };
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
  }

  listSessions(): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC')
      .all() as unknown as SessionRow[];
  }

  setTaskType(id: string, taskType: TaskType) {
    this.db
      .prepare('UPDATE sessions SET task_type = ?, updated_at = ? WHERE id = ?')
      .run(taskType, Date.now(), id);
  }

  updateTitle(id: string, title: string) {
    this.db
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, Date.now(), id);
  }

  addMessage(msg: Omit<ConversationMessage, 'id' | 'createdAt'>): ConversationMessage {
    const full: ConversationMessage = {
      ...msg,
      id: crypto.randomUUID(),
      createdAt: Date.now(),
    };
    this.db
      .prepare(
        'INSERT INTO messages (id, session_id, role, agent_id, content, depth, parent_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        full.id,
        full.sessionId,
        full.role,
        full.agentId ?? null,
        full.content,
        full.depth,
        full.parentId ?? null,
        full.createdAt,
      );
    this.db
      .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
      .run(Date.now(), msg.sessionId);
    return full;
  }

  getMessages(sessionId: string): ConversationMessage[] {
    return this.db
      .prepare(
        'SELECT id, session_id as sessionId, role, agent_id as agentId, content, depth, parent_id as parentId, created_at as createdAt FROM messages WHERE session_id = ? ORDER BY created_at ASC',
      )
      .all(sessionId) as unknown as ConversationMessage[];
  }

  getClaudeSession(sessionId: string, agentId: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT claude_session_id as sid FROM agent_states WHERE session_id = ? AND agent_id = ?',
      )
      .get(sessionId, agentId) as { sid: string | null } | undefined;
    return row?.sid ?? undefined;
  }

  setClaudeSession(sessionId: string, agentId: string, claudeSessionId: string) {
    this.db
      .prepare(
        `INSERT INTO agent_states (session_id, agent_id, claude_session_id) VALUES (?, ?, ?)
         ON CONFLICT(session_id, agent_id) DO UPDATE SET claude_session_id = excluded.claude_session_id`,
      )
      .run(sessionId, agentId, claudeSessionId);
  }

  countAgentCalls(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) as n FROM messages WHERE session_id = ? AND role = ?')
      .get(sessionId, 'agent') as { n: number };
    return row.n;
  }
}

export const sessionManager = new SessionManager();
