import 'dotenv/config';
import { CustomerBilling } from './src/customerBilling.ts';
import { CustomerCheckpoints, CheckpointError } from './src/customerCheckpoints.ts';
import { CustomerZenodo, ZenodoArchiveError } from './src/customerZenodo.ts';
import { repositoryLimitReached, type PlanId } from './src/plans.ts';
import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { CustomerAuth } from './src/customerAuth.ts';
import { mailerFromEnv, type Mailer } from './src/mailer.ts';
import { CustomerData } from './src/customerData.ts';
import { loadLegalPages, legalValuesFromEnv } from './src/legalPages.ts';
import { fileURLToPath, pathToFileURL } from 'url';
import { createServer as createViteServer } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Priority: CLI --port > process.env.PORT > 3000
const portArgIdx = process.argv.indexOf('--port');
const cliPort = portArgIdx !== -1 && process.argv[portArgIdx + 1] ? Number(process.argv[portArgIdx + 1]) : null;
const envPort = process.env.PORT ? Number(process.env.PORT) : null;
const PORT =
  cliPort && Number.isInteger(cliPort) && cliPort > 0
    ? cliPort
    : envPort && Number.isInteger(envPort) && envPort > 0
      ? envPort
      : 3000;
const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex');

// ============================================================================
// 1. TIMEZONE FORMATTER & AUDIT LOGGING
// ============================================================================

export function formatLocalIsoOffset(dateInput: Date = new Date()): string {
  const tzOffsetMin = -dateInput.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const year = dateInput.getFullYear();
  const month = pad(dateInput.getMonth() + 1);
  const day = pad(dateInput.getDate());
  const hours = pad(dateInput.getHours());
  const minutes = pad(dateInput.getMinutes());
  const seconds = pad(dateInput.getSeconds());
  const offsetHours = pad(tzOffsetMin / 60);
  const offsetMinutes = pad(tzOffsetMin % 60);
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offsetHours}:${offsetMinutes}`;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  level: 'INFO' | 'WARNING' | 'ERROR';
  event: string;
  correlation_id: string;
  status_code: number;
  details: string;
}

const auditLogs: AuditLogEntry[] = [];

function recordLog(
  level: 'INFO' | 'WARNING' | 'ERROR',
  event: string,
  statusCode: number,
  details: string,
  correlationId: string = crypto.randomUUID()
): AuditLogEntry {
  const entry: AuditLogEntry = {
    id: crypto.randomUUID(),
    timestamp: formatLocalIsoOffset(new Date()),
    level,
    event,
    correlation_id: correlationId,
    status_code: statusCode,
    details,
  };
  auditLogs.unshift(entry);
  if (auditLogs.length > 80) auditLogs.pop();
  return entry;
}

// ============================================================================
// 2. DATA SOVEREIGNTY DEFINITIONS
// ============================================================================

const BANNED_AI_SCRAPERS = [
  'gptbot',
  'chatgpt-user',
  'claudebot',
  'claude-web',
  'perplexitybot',
  'anthropic-ai',
  'google-extended',
  'bytespider',
  'ccbot',
  'facebookbot',
  'amazonbot',
  'applebot-extended',
  'omgilibot',
  'diffbot',
  'cohere-ai',
  'timpibot',
  'ai2bot',
];

const DYNAMIC_ROBOTS_TXT_CONTENT = `# ==============================================================================
# LaunchPadre Data Sovereignty Architecture — Anti-Scraper Directives
# Notice: Autonomous AI training and dataset extraction are strictly prohibited.
# ==============================================================================

User-agent: GPTBot
Disallow: /

User-agent: ChatGPT-User
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Anthropic-AI
Disallow: /

User-agent: PerplexityBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: Bytespider
Disallow: /

User-agent: CCBot
Disallow: /

# General Crawlers (Strict Code Privacy Boundaries)
User-agent: *
Disallow: /*/src/
Disallow: /*/commits/
Disallow: /*/raw/
Disallow: /*/archive/
Disallow: /*/tree/
Disallow: /*/blob/
Disallow: /api/
Allow: /$
Allow: /robots.txt$
`;

interface ScraperProbeRecord {
  id: string;
  timestamp: string;
  user_agent: string;
  matched_signature: string;
  status: 'intercepted_403' | 'allowed_200';
  client_ip: string;
  path: string;
}

const scraperProbeRecords: ScraperProbeRecord[] = [];

// ============================================================================
// 3. PHASE 3 ENTITIES & DATABASE STATE
// ============================================================================

export interface UserRow {
  id: number;
  username: string;
  email: string;
  plan: 'free' | 'indie_solo' | 'academic_tier';
  is_premium: boolean;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AcademicDoiRow {
  id: number;
  repository_id: number;
  commit_sha: string;
  deposition_id: string;
  doi: string;
  doi_url: string;
  badge_url: string;
  title: string;
  archive_filename: string;
  archive_size_bytes: number;
  creator_name: string;
  creator_affiliation: string;
  minted_at: string;
}

export interface PanicSnapshot {
  id: string;
  repository_id: number;
  forgejo_repo_id: number;
  tag_name: string;
  sanitized_name: string;
  target_commit_sha: string;
  commit_message: string;
  author_name: string;
  author_email: string;
  created_at: string;
  is_head_commit: boolean;
  message?: string;
}

export interface UntrackedSlopItem {
  id: string;
  repository_id: number;
  file_path: string;
  size_bytes: number;
  created_by_slop: string;
  generated_at: string;
}

export type TaskStatus = 'todo' | 'in_progress' | 'done';

export interface RepositoryRow {
  id: number;
  owner_id: number;
  forgejo_repo_id: number;
  name: string;
  full_name: string;
  default_branch: string;
  head_commit_sha: string;
  is_unborn_head: boolean;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: number;
  repository_id: number;
  title: string;
  status: TaskStatus;
  markdown_file_path: string;
  created_at: string;
  updated_at: string;
}

export interface CommitRow {
  id: number;
  repository_id: number;
  commit_sha: string;
  message: string;
  author_name: string;
  author_email: string;
  committed_at: string;
  ingested_at: string;
}

export interface TaskCommitLinkRow {
  task_id: number;
  commit_id: number;
  action_type: string;
  linked_at: string;
}

interface RelationalStore {
  users: UserRow[];
  repositories: RepositoryRow[];
  tasks: TaskRow[];
  commits: CommitRow[];
  task_commit_links: TaskCommitLinkRow[];
  academic_dois: AcademicDoiRow[];
  panic_snapshots: PanicSnapshot[];
  untracked_slop: UntrackedSlopItem[];
  counters: {
    userId: number;
    repoId: number;
    taskId: number;
    commitId: number;
    doiId: number;
  };
}

function createInitialStore(): RelationalStore {
  const now = formatLocalIsoOffset(new Date(Date.now() - 3600_000 * 5));
  const later = formatLocalIsoOffset(new Date(Date.now() - 3600_000 * 2));
  const recent = formatLocalIsoOffset(new Date(Date.now() - 1800_000));

  const headCommit1 = '91b7e4d20a8c3f567890123456789abcdef98765';
  const baselineCommit1 = '8f3d9a12b4e6c7d890123456789abcdef0123456';

  return {
    users: [
      {
        id: 1,
        username: 'elena_solo',
        email: 'elena@launchpadre.dev',
        plan: 'indie_solo',
        is_premium: true,
        stripe_customer_id: 'cus_launchpadre_elena_4092',
        stripe_subscription_id: 'sub_launchpadre_solo_active_01',
        created_at: now,
        updated_at: recent,
      },
      {
        id: 2,
        username: 'prof_turner',
        email: 'turner@stanford.edu',
        plan: 'academic_tier',
        is_premium: true,
        stripe_customer_id: 'cus_launchpadre_turner_8814',
        stripe_subscription_id: 'sub_launchpadre_academic_active_02',
        created_at: now,
        updated_at: later,
      },
    ],
    repositories: [
      {
        id: 1,
        owner_id: 1,
        forgejo_repo_id: 4092,
        name: 'launchpadre-core',
        full_name: 'craftgit/launchpadre-core',
        default_branch: 'main',
        head_commit_sha: headCommit1,
        is_unborn_head: false,
        created_at: now,
        updated_at: recent,
      },
      {
        id: 2,
        owner_id: 2,
        forgejo_repo_id: 8814,
        name: 'zenodo-doi-engine',
        full_name: 'craftgit/zenodo-doi-engine',
        default_branch: 'main',
        head_commit_sha: '2a4e6b8c0d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a',
        is_unborn_head: false,
        created_at: now,
        updated_at: later,
      },
      {
        id: 3,
        owner_id: 1,
        forgejo_repo_id: 9940,
        name: 'fresh-unborn-repo',
        full_name: 'craftgit/fresh-unborn-repo',
        default_branch: 'main',
        head_commit_sha: '',
        is_unborn_head: true,
        created_at: recent,
        updated_at: recent,
      },
    ],
    tasks: [
      {
        id: 1,
        repository_id: 1,
        title: 'Implement constant-time X-Gitea-Signature HMAC-SHA256 verification',
        status: 'done',
        markdown_file_path: '.launchpadre/tasks/implement-constant-time-x-gitea-signature-hmac-sha256-verificati.md',
        created_at: now,
        updated_at: later,
      },
      {
        id: 2,
        repository_id: 1,
        title: 'Configure asyncpg connection pool with SQLAlchemy 2.0 session factory',
        status: 'done',
        markdown_file_path: 'docs/kanban/asyncpg-connection-pool.md',
        created_at: now,
        updated_at: later,
      },
      {
        id: 3,
        repository_id: 1,
        title: 'Add bidirectional AST parser for Markdown frontmatter synchronization',
        status: 'in_progress',
        markdown_file_path: '.launchpadre/tasks/add-bidirectional-ast-parser-for-markdown-frontmatter-synchroniz.md',
        created_at: later,
        updated_at: recent,
      },
      {
        id: 4,
        repository_id: 1,
        title: 'Support Zenodo REST API deposition lifecycle with DOI citation badges',
        status: 'done',
        markdown_file_path: 'docs/kanban/zenodo-academic-doi-minting.md',
        created_at: recent,
        updated_at: recent,
      },
      {
        id: 5,
        repository_id: 1,
        title: 'Implement Stripe checkout session with client_reference_id mapping',
        status: 'done',
        markdown_file_path: 'docs/kanban/stripe-monetization-framework.md',
        created_at: recent,
        updated_at: recent,
      },
    ],
    commits: [
      {
        id: 1,
        repository_id: 1,
        commit_sha: baselineCommit1,
        message: 'feat(core): initial production bootstrap\ntodo: Implement constant-time X-Gitea-Signature HMAC-SHA256 verification',
        author_name: 'Elena Rostova',
        author_email: 'elena@launchpadre.dev',
        committed_at: now,
        ingested_at: now,
      },
      {
        id: 2,
        repository_id: 1,
        commit_sha: 'c4a91e07d2b5f8a3190456789abcdef012345678',
        message: 'sec(hmac): verify raw bytes\nfix: Implement constant-time X-Gitea-Signature HMAC-SHA256 verification',
        author_name: 'Elena Rostova',
        author_email: 'elena@launchpadre.dev',
        committed_at: later,
        ingested_at: later,
      },
      {
        id: 3,
        repository_id: 1,
        commit_sha: headCommit1,
        message: 'feat(fintech): ship Stripe & Zenodo engine\nclose: Support Zenodo REST API deposition lifecycle with DOI citation badges\nclose: Implement Stripe checkout session with client_reference_id mapping',
        author_name: 'Elena Rostova',
        author_email: 'elena@launchpadre.dev',
        committed_at: recent,
        ingested_at: recent,
      },
    ],
    task_commit_links: [
      { task_id: 1, commit_id: 1, action_type: 'created_todo', linked_at: now },
      { task_id: 1, commit_id: 2, action_type: 'resolved_fix', linked_at: later },
      { task_id: 4, commit_id: 3, action_type: 'resolved_close', linked_at: recent },
      { task_id: 5, commit_id: 3, action_type: 'resolved_close', linked_at: recent },
    ],
    academic_dois: [
      {
        id: 1,
        repository_id: 1,
        commit_sha: headCommit1,
        deposition_id: '10884920',
        doi: '10.5281/zenodo.10884920',
        doi_url: 'https://doi.org/10.5281/zenodo.10884920',
        badge_url: 'https://zenodo.org/badge/DOI/10.5281/zenodo.10884920.svg',
        title: 'LaunchPadre Core Engine v1.0.0 — Open Source Git Forge Architecture',
        archive_filename: 'launchpadre_core_91b7e4d2.zip',
        archive_size_bytes: 428900,
        creator_name: 'Elena Rostova',
        creator_affiliation: 'LaunchPadre Systems Research',
        minted_at: recent,
      },
    ],
    panic_snapshots: [
      {
        id: 'ps_1',
        repository_id: 1,
        forgejo_repo_id: 4092,
        tag_name: 'panic_room_launchpadre_baseline_stable',
        sanitized_name: 'baseline_stable',
        target_commit_sha: baselineCommit1,
        commit_message: 'feat(core): initial production bootstrap',
        author_name: 'Elena Rostova',
        author_email: 'elena@launchpadre.dev',
        created_at: now,
        is_head_commit: false,
        message: 'Pre-migration verified baseline release snapshot',
      },
      {
        id: 'ps_2',
        repository_id: 1,
        forgejo_repo_id: 4092,
        tag_name: 'panic_room_launchpadre_pre_fintech_deployment',
        sanitized_name: 'pre_fintech_deployment',
        target_commit_sha: headCommit1,
        commit_message: 'feat(fintech): ship Stripe & Zenodo engine',
        author_name: 'Elena Rostova',
        author_email: 'elena@launchpadre.dev',
        created_at: recent,
        is_head_commit: true,
        message: 'Checkpoint before Stripe webhook listener activation',
      },
    ],
    untracked_slop: [],
    counters: {
      userId: 2,
      repoId: 3,
      taskId: 5,
      commitId: 3,
      doiId: 1,
    },
  };
}

function createEmptyStore(): RelationalStore {
  return {
    users: [],
    repositories: [],
    tasks: [],
    commits: [],
    task_commit_links: [],
    academic_dois: [],
    panic_snapshots: [],
    untracked_slop: [],
    counters: {
      userId: 0,
      repoId: 0,
      taskId: 0,
      commitId: 0,
      doiId: 0,
    },
  };
}

// Mutex locks per repository
const repoExecutionLocks = new Map<number, boolean>();
async function acquireRepoLock(repoId: number): Promise<() => void> {
  while (repoExecutionLocks.get(repoId)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  repoExecutionLocks.set(repoId, true);
  return () => {
    repoExecutionLocks.delete(repoId);
  };
}

function sanitizeSnapshotName(name: string): string {
  const clean = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return (clean || 'manual_checkpoint').slice(0, 64);
}

function hydrateTask(task: TaskRow, store: RelationalStore) {
  const repo = store.repositories.find((r) => r.id === task.repository_id);
  const links = store.task_commit_links.filter((l) => l.task_id === task.id);
  const commits = links
    .map((link) => {
      const commit = store.commits.find((c) => c.id === link.commit_id);
      if (!commit) return null;
      return {
        commit_sha: commit.commit_sha,
        action_type: link.action_type,
        message: commit.message,
        author_name: commit.author_name,
        committed_at: commit.committed_at,
        linked_at: link.linked_at,
      };
    })
    .filter(Boolean);

  return {
    id: task.id,
    repository_id: task.repository_id,
    forgejo_repo_id: repo ? repo.forgejo_repo_id : task.repository_id,
    title: task.title,
    status: task.status,
    markdown_file_path: task.markdown_file_path,
    created_at: task.created_at,
    updated_at: task.updated_at,
    commits,
  };
}

// ============================================================================
// 4. EXPRESS SERVER SETUP
// ============================================================================

export interface CreateAppOptions {
  workspaceDbPath?: string;
  customerGitRoot?: string;
  production?: boolean;
  attachVite?: boolean;
  billingRequest?: typeof fetch;
  zenodoRequest?: typeof fetch;
  zenodoToken?: string;
  zenodoBaseUrl?: string;
  mailer?: Mailer;
  publicOrigin?: string;
  legalValues?: Record<string, string>;
}

export async function createApp(options: CreateAppOptions = {}) {
  const workspacePath =
    options.workspaceDbPath ??
    (process.env.LAUNCHPADRE_WORKSPACE_DB || path.join(__dirname, 'data', 'workspace-runtime.db'));
  if (workspacePath !== ':memory:') {
    fs.mkdirSync(path.dirname(workspacePath), { recursive: true });
  }
  const workspaceDatabase = new DatabaseSync(workspacePath);
  workspaceDatabase.exec('PRAGMA foreign_keys = ON;');
  if (workspacePath !== ':memory:') {
    workspaceDatabase.exec('PRAGMA journal_mode = WAL;');
  }
  workspaceDatabase.exec('PRAGMA busy_timeout = 5000;');
  workspaceDatabase.exec(
    `CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, body TEXT NOT NULL)`
  );

  const production = options.production ?? process.env.NODE_ENV === 'production';
  const seedDemo = !production && process.env.LAUNCHPADRE_SEED_DEMO === 'true';
  const savedWorkspace = workspaceDatabase
    .prepare('SELECT version, body FROM workspace WHERE id=1')
    .get() as { version: number; body: string } | undefined;
  if (savedWorkspace && savedWorkspace.version !== 1) {
    throw new Error(`Unsupported workspace version ${savedWorkspace.version}`);
  }
  let db: RelationalStore = savedWorkspace
    ? (JSON.parse(savedWorkspace.body) as RelationalStore)
    : seedDemo
      ? createInitialStore()
      : createEmptyStore();

  function persistWorkspace() {
    workspaceDatabase
      .prepare('INSERT INTO workspace (id, version, body) VALUES (1, 1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(JSON.stringify(db));
  }
  if (!savedWorkspace) persistWorkspace();

  recordLog(
    'INFO',
    'ENGINE_BOOT',
    200,
    `Initialized LaunchPadre Core Engine (${production ? 'production' : 'development'})`
  );

  const app = express();
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy === 'true') {
    app.set('trust proxy', 1);
  } else if (trustProxy && /^\d+$/.test(trustProxy)) {
    app.set('trust proxy', Number(trustProxy));
  }

  let mailer: Mailer;
  let publicOrigin: string;
  try {
    mailer = options.mailer ?? mailerFromEnv(production);
    publicOrigin = (options.publicOrigin ?? process.env.PUBLIC_ORIGIN ?? '').replace(/\/+$/, '');
    if (!publicOrigin && !production) publicOrigin = `http://localhost:${PORT}`;
    if (production && !/^https:\/\/[^\s/]+$/.test(publicOrigin)) {
      throw new Error('Production requires PUBLIC_ORIGIN as an https origin (e.g. https://app.example.com)');
    }
  } catch (error) {
    workspaceDatabase.close();
    throw error;
  }
  let legalPages: ReturnType<typeof loadLegalPages>;
  let legalValues: Record<string, string>;
  try {
    legalValues = { ...legalValuesFromEnv(publicOrigin), ...options.legalValues };
    legalPages = loadLegalPages(path.join(__dirname, 'docs', 'legal'), legalValues, production);
  } catch (error) {
    workspaceDatabase.close();
    throw error;
  }
  // The Terms version is the effective date: bumping LEGAL_EFFECTIVE_DATE makes every customer accept again.
  const termsVersion = legalValues.EFFECTIVE_DATE ?? 'dev';
  const customerAuth = new CustomerAuth(workspaceDatabase, termsVersion);
  // Links in account emails always use the configured origin, never the request Host header.
  const sendMail = (to: string, subject: string, text: string) => {
    void mailer.send({ to, subject, text }).catch((error) => {
      console.error('Failed to send account email:', error instanceof Error ? error.message : error);
    });
  };
  const sendVerificationEmail = (customerId: string, email: string) => {
    const token = customerAuth.issueToken(customerId, 'verify_email');
    if (!token) return;
    sendMail(
      email,
      'Verify your LaunchPadre email',
      `Confirm your email address to finish setting up LaunchPadre:\n\n${publicOrigin}/?verify=${token}\n\nThis link expires in 24 hours. If you did not create an account, ignore this message.`
    );
  };
  const customerBilling = new CustomerBilling(workspaceDatabase, options.billingRequest);
  app.disable('x-powered-by');
  const accessToken = process.env.LAUNCHPADRE_ACCESS_TOKEN;
  const sessionSecret = process.env.WEBHOOK_SECRET || '';
  const sessionSignature = () =>
    crypto.createHmac('sha256', sessionSecret).update('launchpadre-admin-session-v1').digest('hex');
  if (
    production &&
    (!accessToken || accessToken.length < 32 || !process.env.WEBHOOK_SECRET || process.env.WEBHOOK_SECRET.length < 32)
  ) {
    workspaceDatabase.close();
    throw new Error('Production requires LAUNCHPADRE_ACCESS_TOKEN and WEBHOOK_SECRET (32+ characters each)');
  }

  // Health & readiness probes (always reachable by load balancers and uptime monitors)
  app.get('/healthz', (_req: Request, res: Response) => {
    try {
      workspaceDatabase.prepare('SELECT 1').get();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ status: 'ok', version: '1.0.0' });
    } catch {
      res.status(503).json({ status: 'error' });
    }
  });
  app.get('/readyz', (_req: Request, res: Response) => {
    try {
      workspaceDatabase.prepare('SELECT 1').get();
      const clientBuilt = !production || fs.existsSync(path.join(__dirname, 'dist', 'index.html'));
      res.setHeader('Cache-Control', 'no-store');
      if (!clientBuilt) {
        res.status(503).json({ status: 'not_ready', reason: 'client_not_built' });
        return;
      }
      res.json({ status: 'ready', version: '1.0.0' });
    } catch {
      res.status(503).json({ status: 'not_ready', reason: 'database_unavailable' });
    }
  });

  // Layer A: robots.txt
  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(DYNAMIC_ROBOTS_TXT_CONTENT);
  });

  // Global security headers
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (production) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Layer B Data Sovereignty Middleware: block known AI training scrapers across app & API
  app.use((req: Request, res: Response, next: NextFunction) => {
    const userAgent = (req.header('user-agent') || '').toLowerCase().trim();
    if (userAgent) {
      for (const sig of BANNED_AI_SCRAPERS) {
        if (userAgent.includes(sig)) {
          const clientIp = req.ip || 'unknown';
          recordLog('WARNING', 'SCRAPER_BLOCKED_403', 403, `Blocked AI bot '${userAgent.slice(0, 50)}'`);
          scraperProbeRecords.unshift({
            id: crypto.randomUUID(),
            timestamp: formatLocalIsoOffset(new Date()),
            user_agent: userAgent,
            matched_signature: sig,
            status: 'intercepted_403',
            client_ip: clientIp,
            path: req.path,
          });
          if (scraperProbeRecords.length > 200) scraperProbeRecords.pop();
          res.status(403).type('text/plain').send(`403 Forbidden: AI scrapers blocked by LaunchPadre. Matched: ${sig}\n`);
          return;
        }
      }
    }
    next();
  });

  // Customer cookie uses SameSite=Lax so Stripe top-level GET returns preserve the session,
  // paired with strict same-origin CSRF verification on every mutating customer request.
  const customerCookie = (req: Request) =>
    req.header('cookie')?.match(/(?:^|;\s*)lp_customer=([a-f0-9]{64})(?:;|$)/)?.[1] || '';
  const customerCookieOptions = `HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${production ? '; Secure' : ''}`;

  const verifySameOrigin = (req: Request, res: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const fetchSite = req.header('sec-fetch-site');
    if (fetchSite === 'cross-site') {
      res.status(403).json({ error: 'Cross-site request blocked' });
      return;
    }
    const origin = req.header('origin');
    const host = req.get('host');
    if (origin && host && origin !== `${req.protocol}://${host}`) {
      res.status(403).json({ error: 'Origin mismatch' });
      return;
    }
    next();
  };

  const registrationAttempts = new Map<string, { count: number; resetAt: number }>();
  const authThrottle = (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    if (registrationAttempts.size > 1000) {
      for (const [k, v] of registrationAttempts) {
        if (v.resetAt <= now) registrationAttempts.delete(k);
      }
    }
    const prior = registrationAttempts.get(key);
    const entry = prior && prior.resetAt > now ? prior : { count: 0, resetAt: now + 15 * 60_000 };
    entry.count += 1;
    registrationAttempts.set(key, entry);
    if (entry.count > 20) {
      res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
      return;
    }
    next();
  };

  app.use('/api/customer', verifySameOrigin);

  app.post('/api/customer/register', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    try {
      const email = req.body?.email;
      const password = req.body?.password;
      if (typeof email !== 'string' || typeof password !== 'string') {
        res.status(400).json({ error: 'Email and password are required' });
        return;
      }
      if (req.body?.accepted_terms !== true) {
        res.status(400).json({ error: 'You must accept the Terms of Service and Privacy Policy' });
        return;
      }
      const account = customerAuth.register(email, password, new Date().toISOString());
      sendVerificationEmail(account.id, account.email);
      res.status(201).json(account);
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint')) {
        res.status(409).json({ error: 'Account already exists' });
        return;
      }
      const message =
        error instanceof Error &&
        (error.message.includes('email') || error.message.includes('Password'))
          ? error.message
          : 'Registration failed or credentials invalid';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/customer/login', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const email = req.body?.email;
    const password = req.body?.password;
    if (typeof email !== 'string' || typeof password !== 'string' || password.length > 1024) {
      res.status(400).json({ error: 'Invalid credentials' });
      return;
    }
    const login = customerAuth.login(email, password);
    if (!login) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }
    if ('unverified' in login) {
      res.status(403).json({
        error: 'Verify your email to sign in. Check your inbox or request a new link.',
        code: 'email_unverified',
      });
      return;
    }
    res.setHeader('Set-Cookie', `lp_customer=${login.token}; ${customerCookieOptions}`);
    res.json({ status: 'authenticated' });
  });

  // Account-recovery endpoints answer identically whether or not the email has an account.
  app.post('/api/customer/verify-email', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const token = req.body?.token;
    if (typeof token !== 'string' || !customerAuth.verifyEmail(token)) {
      res.status(400).json({ error: 'This verification link is invalid or has expired.' });
      return;
    }
    res.json({ status: 'email_verified' });
  });

  app.post('/api/customer/resend-verification', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const email = req.body?.email;
    if (typeof email !== 'string' || email.length > 254) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }
    const account = customerAuth.findForToken(email);
    if (account && !account.verified) sendVerificationEmail(account.id, account.email);
    res.json({ status: 'sent_if_account_exists' });
  });

  app.post('/api/customer/forgot-password', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const email = req.body?.email;
    if (typeof email !== 'string' || email.length > 254) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }
    const account = customerAuth.findForToken(email);
    const token = account ? customerAuth.issueToken(account.id, 'reset_password') : null;
    if (account && token) {
      sendMail(
        account.email,
        'Reset your LaunchPadre password',
        `Use this link to choose a new password:\n\n${publicOrigin}/?reset=${token}\n\nThe link expires in 1 hour and works once. If you did not request this, ignore this message; your password has not changed.`
      );
    }
    res.json({ status: 'sent_if_account_exists' });
  });

  app.post('/api/customer/reset-password', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const token = req.body?.token;
    const password = req.body?.password;
    if (typeof token !== 'string' || typeof password !== 'string') {
      res.status(400).json({ error: 'Token and new password are required' });
      return;
    }
    try {
      if (!customerAuth.resetPassword(token, password)) {
        res.status(400).json({ error: 'This reset link is invalid or has expired.' });
        return;
      }
      res.json({ status: 'password_reset' });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Unable to reset password' });
    }
  });

  app.get('/api/customer/me', (req: Request, res: Response) => {
    const customer = customerAuth.session(customerCookie(req));
    if (!customer) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.json(customer);
  });

  // Customer-scoped data is intentionally separate from legacy demonstration state.
  workspaceDatabase.exec(`CREATE TABLE IF NOT EXISTS customer_repositories (
    id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customer_accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_customer_repositories_owner ON customer_repositories(customer_id);
  CREATE TABLE IF NOT EXISTS customer_tasks (
    id TEXT PRIMARY KEY, repository_id TEXT NOT NULL REFERENCES customer_repositories(id) ON DELETE CASCADE,
    title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo','in_progress','done')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_customer_tasks_repo ON customer_tasks(repository_id);`);

  // Signed-in customer, regardless of Terms status. Used only where a customer who declines the
  // updated Terms must still be able to act (accept them, export their data, delete the account).
  const requireCustomerAnyTerms = (req: Request, res: Response, next: NextFunction) => {
    const customer = customerAuth.session(customerCookie(req));
    if (!customer) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    res.locals.customer = customer;
    next();
  };
  const requireCustomer = (req: Request, res: Response, next: NextFunction) =>
    requireCustomerAnyTerms(req, res, () => {
      if (!res.locals.customer.terms_current) {
        res.status(403).json({
          error: 'Reload the page to review and accept the updated Terms of Service and Privacy Policy.',
          code: 'terms_acceptance_required',
        });
        return;
      }
      next();
    });

  app.post('/api/customer/accept-terms', express.json({ limit: '4kb' }), requireCustomerAnyTerms, (req: Request, res: Response) => {
    if (req.body?.accepted_terms !== true) {
      res.status(400).json({ error: 'You must accept the Terms of Service and Privacy Policy to continue' });
      return;
    }
    customerAuth.acceptTerms(res.locals.customer.id);
    res.json({ status: 'accepted' });
  });

  const checkpoints = new CustomerCheckpoints(
    workspaceDatabase,
    options.customerGitRoot ?? process.env.LAUNCHPADRE_CUSTOMER_GIT_ROOT
  );
  const zenodo = new CustomerZenodo(workspaceDatabase, checkpoints, options.zenodoRequest, {
    token: options.zenodoToken,
    baseUrl: options.zenodoBaseUrl,
  });

  const customerData = new CustomerData(workspaceDatabase, customerAuth, customerBilling, checkpoints, zenodo);

  app.get('/api/customer/export', requireCustomerAnyTerms, (_req: Request, res: Response) => {
    const data = customerData.export(res.locals.customer.id);
    if (!data) {
      res.status(404).json({ error: 'Account not found' });
      return;
    }
    res.setHeader('Content-Disposition', `attachment; filename="launchpadre-export-${data.exported_at.slice(0, 10)}.json"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  });

  app.post(
    '/api/customer/delete-account',
    express.json({ limit: '4kb' }),
    requireCustomerAnyTerms,
    authThrottle,
    async (req: Request, res: Response) => {
      const { id, email } = res.locals.customer as { id: string; email: string };
      if (req.body?.confirm !== 'DELETE' || typeof req.body?.password !== 'string') {
        res.status(400).json({ error: 'Enter your password and type DELETE to confirm' });
        return;
      }
      if (!customerAuth.checkPassword(id, req.body.password)) {
        res.status(401).json({ error: 'Password is incorrect' });
        return;
      }
      try {
        await customerData.deleteAccount(id);
      } catch (error) {
        console.error('Account deletion failed:', error instanceof Error ? error.message : error);
        const known = error instanceof ZenodoArchiveError || error instanceof CheckpointError;
        res.status(known ? error.status : 502).json({
          error: known
            ? error.message
            : 'We could not cancel your subscription, so nothing was deleted. Try again shortly or contact support.',
        });
        return;
      }
      recordLog('INFO', 'ACCOUNT_DELETED', 200, 'Customer account deleted at the customer\'s request');
      sendMail(
        email,
        'Your LaunchPadre account was deleted',
        'Your LaunchPadre account, workspace data and subscription have been deleted. Records we must keep for tax or legal reasons, and anything you published to Zenodo, are not affected.\n\nIf you did not request this, contact us immediately.'
      );
      res.setHeader('Set-Cookie', `lp_customer=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${production ? '; Secure' : ''}`);
      res.json({ status: 'deleted' });
    }
  );

  function checkpointResponse(res: Response, action: () => unknown, status = 200) {
    try {
      res.status(status).json(action());
    } catch (error) {
      if (error instanceof CheckpointError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      const message =
        error instanceof Error && !('code' in error) && !('status' in error)
          ? error.message
          : 'Git operation failed. Verify the repository path and Git state with your workspace operator.';
      res.status(409).json({ error: message });
    }
  }

  async function zenodoResponse(res: Response, action: () => Promise<unknown> | unknown, status = 200) {
    try {
      res.status(status).json(await action());
    } catch (error) {
      if (error instanceof ZenodoArchiveError || error instanceof CheckpointError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      const message =
        error instanceof Error && !('code' in error) && !('status' in error)
          ? error.message
          : 'Zenodo operation failed.';
      res.status(502).json({ error: message });
    }
  }

  app.post('/api/customer/password', express.json({ limit: '4kb' }), requireCustomer, (req: Request, res: Response) => {
    const currentPassword = req.body?.current_password;
    const newPassword = req.body?.new_password;
    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      currentPassword.length > 1024 ||
      newPassword.length > 1024
    ) {
      res.status(400).json({ error: 'Current and new passwords are required' });
      return;
    }
    try {
      const updated = customerAuth.changePassword(
        res.locals.customer.id,
        currentPassword,
        newPassword,
        customerCookie(req)
      );
      if (!updated) {
        res.status(401).json({ error: 'Current password is incorrect' });
        return;
      }
      res.json({ status: 'password_updated' });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Unable to update password' });
    }
  });

  app.get('/api/customer/repositories/:id/checkpoints', requireCustomer, (req, res) => {
    checkpointResponse(res, () => checkpoints.info(res.locals.customer, String(req.params.id)));
  });
  app.put('/api/customer/repositories/:id/git', express.json({ limit: '4kb' }), requireCustomer, (req, res) => {
    checkpointResponse(res, () => checkpoints.bind(res.locals.customer, String(req.params.id), req.body?.relative_path));
  });
  app.post('/api/customer/repositories/:id/checkpoints', express.json({ limit: '4kb' }), requireCustomer, (req, res) => {
    checkpointResponse(res, () => checkpoints.create(res.locals.customer, String(req.params.id), req.body?.name), 201);
  });
  app.post('/api/customer/repositories/:id/restore', express.json({ limit: '4kb' }), requireCustomer, (req, res) => {
    checkpointResponse(res, () => checkpoints.rollback(res.locals.customer, String(req.params.id), req.body || {}));
  });

  app.get('/api/customer/repositories/:id/zenodo', requireCustomer, (req, res) => {
    void zenodoResponse(res, () => zenodo.list(res.locals.customer, String(req.params.id)));
  });
  app.post('/api/customer/repositories/:id/zenodo/drafts', express.json({ limit: '16kb' }), requireCustomer, (req, res) => {
    void zenodoResponse(
      res,
      () => zenodo.createDraft(res.locals.customer, String(req.params.id), req.body || {}),
      201
    );
  });
  app.post(
    '/api/customer/repositories/:id/zenodo/drafts/:archiveId/publish',
    express.json({ limit: '4kb' }),
    requireCustomer,
    (req, res) => {
      void zenodoResponse(res, () =>
        zenodo.publishDraft(
          res.locals.customer,
          String(req.params.id),
          String(req.params.archiveId),
          req.body?.confirm
        )
      );
    }
  );

  app.get('/api/customer/billing/offers', requireCustomer, (_req, res) => {
    res.json({
      plan: res.locals.customer.plan,
      mode: customerBilling.mode(),
      has_portal: customerBilling.hasBillingAccount(res.locals.customer.id),
      open_checkout: customerBilling.hasOpenCheckout(res.locals.customer.id),
      pending_review: customerBilling.hasPendingReview(res.locals.customer.id),
      offers: customerBilling.offers(),
    });
  });
  app.post('/api/customer/billing/checkout', express.json({ limit: '4kb' }), requireCustomer, async (req, res) => {
    const { plan, interval } = req.body || {};
    if (!customerBilling.offers().some(offer => offer.plan === plan && offer.interval === interval)) {
      res.status(503).json({ error: 'This checkout option is unavailable' });
      return;
    }
    try {
      res.json(await customerBilling.checkout(res.locals.customer, plan, interval));
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('Cancel your open checkout') || msg.includes('existing subscription')) {
        res.status(409).json({ error: msg });
        return;
      }
      res
        .status(502)
        .json({ error: 'Checkout could not start. Check Stripe configuration or manage an existing subscription.' });
    }
  });
  app.post('/api/customer/billing/checkout/cancel', requireCustomer, async (_req, res) => {
    try {
      res.json(await customerBilling.cancelCheckout(res.locals.customer));
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (msg.includes('No cancellable checkout') || msg.includes('already completed')) {
        res.status(409).json({ error: msg });
        return;
      }
      res.status(502).json({ error: 'Could not cancel the pending checkout session.' });
    }
  });
  app.post('/api/customer/billing/portal', requireCustomer, async (_req, res) => {
    try {
      res.json(await customerBilling.portal(res.locals.customer));
    } catch (error) {
      const message =
        error instanceof Error && error.message.includes('billing profile')
          ? error.message
          : 'Billing portal could not open. Check Stripe Customer Portal configuration.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/customer/repositories', requireCustomer, (_req: Request, res: Response) => {
    const rows = workspaceDatabase
      .prepare(
        `SELECT r.id, r.name, r.created_at, b.relative_path AS git_path,
                (SELECT COUNT(*) FROM customer_tasks t WHERE t.repository_id = r.id) AS task_count
         FROM customer_repositories r
         LEFT JOIN customer_git_bindings b ON b.repository_id = r.id
         WHERE r.customer_id=?
         ORDER BY r.created_at DESC`
      )
      .all(res.locals.customer.id);
    res.json(rows);
  });

  app.post('/api/customer/repositories', express.json({ limit: '4kb' }), requireCustomer, (req: Request, res: Response) => {
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      res.status(400).json({ error: 'Enter a repository name between 1 and 120 characters' });
      return;
    }
    workspaceDatabase.exec('BEGIN IMMEDIATE');
    try {
      const account = workspaceDatabase
        .prepare('SELECT plan FROM customer_accounts WHERE id=?')
        .get(res.locals.customer.id) as { plan: PlanId } | undefined;
      const count = workspaceDatabase
        .prepare('SELECT COUNT(*) AS total FROM customer_repositories WHERE customer_id=?')
        .get(res.locals.customer.id) as { total: number } | undefined;
      if (repositoryLimitReached(account?.plan ?? 'free', Number(count?.total))) {
        workspaceDatabase.exec('ROLLBACK');
        res.status(402).json({ error: 'Free Developer allows up to three repositories. Delete one or upgrade your plan.' });
        return;
      }
      const id = crypto.randomUUID();
      const trimmed = name.trim();
      const createdAt = new Date().toISOString();
      workspaceDatabase
        .prepare('INSERT INTO customer_repositories (id,customer_id,name,created_at) VALUES (?,?,?,?)')
        .run(id, res.locals.customer.id, trimmed, createdAt);
      workspaceDatabase.exec('COMMIT');
      res.status(201).json({ id, name: trimmed, created_at: createdAt });
    } catch (error) {
      try {
        workspaceDatabase.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  });

  app.patch('/api/customer/repositories/:id', express.json({ limit: '4kb' }), requireCustomer, (req: Request, res: Response) => {
    const name = req.body?.name;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      res.status(400).json({ error: 'Enter a repository name between 1 and 120 characters' });
      return;
    }
    const trimmed = name.trim();
    const updated = workspaceDatabase
      .prepare('UPDATE customer_repositories SET name=? WHERE id=? AND customer_id=?')
      .run(trimmed, req.params.id, res.locals.customer.id);
    if (!updated.changes) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    res.json({ id: req.params.id, name: trimmed });
  });

  app.delete('/api/customer/repositories/:id', requireCustomer, (req: Request, res: Response) => {
    const deleted = workspaceDatabase
      .prepare('DELETE FROM customer_repositories WHERE id=? AND customer_id=?')
      .run(req.params.id, res.locals.customer.id);
    if (!deleted.changes) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    res.json({ status: 'deleted', id: req.params.id });
  });

  app.get('/api/customer/repositories/:id/tasks', requireCustomer, (req: Request, res: Response) => {
    const repo = workspaceDatabase
      .prepare('SELECT id FROM customer_repositories WHERE id=? AND customer_id=?')
      .get(req.params.id, res.locals.customer.id);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    res.json(
      workspaceDatabase
        .prepare('SELECT id,title,status,created_at FROM customer_tasks WHERE repository_id=? ORDER BY created_at DESC')
        .all(req.params.id)
    );
  });

  app.post('/api/customer/repositories/:id/tasks', express.json({ limit: '4kb' }), requireCustomer, (req: Request, res: Response) => {
    const repo = workspaceDatabase
      .prepare('SELECT id FROM customer_repositories WHERE id=? AND customer_id=?')
      .get(req.params.id, res.locals.customer.id);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    const title = req.body?.title;
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 250) {
      res.status(400).json({ error: 'Enter a task title between 1 and 250 characters' });
      return;
    }
    const id = crypto.randomUUID();
    const trimmed = title.trim();
    const createdAt = new Date().toISOString();
    workspaceDatabase
      .prepare('INSERT INTO customer_tasks (id,repository_id,title,created_at) VALUES (?,?,?,?)')
      .run(id, req.params.id, trimmed, createdAt);
    res.status(201).json({ id, title: trimmed, status: 'todo', created_at: createdAt });
  });

  app.patch('/api/customer/tasks/:id', express.json({ limit: '4kb' }), requireCustomer, (req: Request, res: Response) => {
    const hasStatus = req.body?.status !== undefined;
    const hasTitle = req.body?.title !== undefined;
    if (!hasStatus && !hasTitle) {
      res.status(400).json({ error: 'Provide status or title to update' });
      return;
    }
    const status = req.body?.status;
    if (hasStatus && !['todo', 'in_progress', 'done'].includes(status)) {
      res.status(400).json({ error: 'Invalid status' });
      return;
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (hasTitle && (!title || title.length > 250)) {
      res.status(400).json({ error: 'Enter a task title between 1 and 250 characters' });
      return;
    }
    const existing = workspaceDatabase
      .prepare(
        `SELECT t.id, t.title, t.status FROM customer_tasks t
         JOIN customer_repositories r ON r.id = t.repository_id
         WHERE t.id=? AND r.customer_id=?`
      )
      .get(req.params.id, res.locals.customer.id) as { id: string; title: string; status: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    const nextStatus = hasStatus ? status : existing.status;
    const nextTitle = hasTitle ? title : existing.title;
    workspaceDatabase
      .prepare('UPDATE customer_tasks SET status=?, title=? WHERE id=?')
      .run(nextStatus, nextTitle, existing.id);
    res.json({ id: existing.id, title: nextTitle, status: nextStatus });
  });

  app.delete('/api/customer/tasks/:id', requireCustomer, (req: Request, res: Response) => {
    const deleted = workspaceDatabase
      .prepare(
        `DELETE FROM customer_tasks WHERE id=? AND repository_id IN
         (SELECT id FROM customer_repositories WHERE customer_id=?)`
      )
      .run(req.params.id, res.locals.customer.id);
    if (!deleted.changes) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    res.json({ status: 'deleted', id: req.params.id });
  });

  app.post('/api/customer/logout', (req: Request, res: Response) => {
    const token = customerCookie(req);
    if (token) customerAuth.logout(token);
    res.setHeader(
      'Set-Cookie',
      `lp_customer=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${production ? '; Secure' : ''}`
    );
    res.json({ status: 'logged_out' });
  });

  app.post('/auth/login', express.json({ limit: '4kb' }), authThrottle, (req: Request, res: Response) => {
    const supplied = typeof req.body?.token === 'string' ? req.body.token : '';
    if (
      !accessToken ||
      supplied.length !== accessToken.length ||
      !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(accessToken))
    ) {
      res.status(401).json({ error: 'Invalid access token' });
      return;
    }
    res.setHeader(
      'Set-Cookie',
      `lp_session=${sessionSignature()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${production ? '; Secure' : ''}`
    );
    res.json({ status: 'authenticated' });
  });
  app.post('/auth/logout', (_req: Request, res: Response) => {
    res.setHeader(
      'Set-Cookie',
      `lp_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${production ? '; Secure' : ''}`
    );
    res.json({ status: 'logged_out' });
  });
  app.get('/auth/session', (req: Request, res: Response) => {
    const cookie = req.header('cookie')?.match(/(?:^|;\s*)lp_session=([a-f0-9]{64})(?:;|$)/)?.[1] || '';
    const expected = sessionSignature();
    res.json({
      authenticated: Boolean(
        accessToken && cookie.length === expected.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(expected))
      ),
    });
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      !production ||
      req.path === '/healthz' ||
      req.path === '/robots.txt' ||
      req.path === '/' ||
      req.path.startsWith('/assets/')
    ) {
      return next();
    }
    if (req.path.startsWith('/api/customer/')) return next();
    if (req.path === '/api/v1/webhooks/git-core' || req.path === '/api/v1/billing/webhooks/stripe') return next();
    if (!req.path.startsWith('/api/')) return next();
    const cookie = req.header('cookie')?.match(/(?:^|;\s*)lp_session=([a-f0-9]{64})(?:;|$)/)?.[1] || '';
    const expected = sessionSignature();
    if (cookie.length === expected.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(expected))) {
      if (
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        req.header('origin') &&
        req.header('origin') !== `${req.protocol}://${req.get('host')}`
      ) {
        res.status(403).json({ error: 'Origin mismatch' });
        return;
      }
      return next();
    }
    const supplied = req.header('Authorization')?.replace(/^Bearer\s+/i, '') || '';
    if (
      !accessToken ||
      supplied.length !== accessToken.length ||
      !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(accessToken))
    ) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  });

  // Raw body captures for webhooks
  app.use('/api/v1/webhooks/git-core', express.raw({ type: '*/*', limit: '5mb' }));
  app.use('/api/v1/billing/webhooks/stripe', express.raw({ type: '*/*', limit: '2mb' }));
  app.use(express.json({ limit: '5mb' }));
  // Persist successful legacy /api/v1/ mutations to the workspace store.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith('/api/v1/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          try {
            persistWorkspace();
          } catch (error) {
            console.error('Workspace persistence failed:', error);
          }
        }
      });
    }
    next();
  });

  // ==========================================================================
  // PHASE 3: STRIPE BILLING LIFECYCLE
  // ==========================================================================

  // POST /api/v1/billing/checkout-session
  app.post('/api/v1/billing/checkout-session', (req: Request, res: Response) => {
    const userId = Number(req.body?.user_id);
    const planId = String(req.body?.plan_id || '').trim().toLowerCase();

    const planPrices: Record<string, { name: string; price: number }> = {
      indie_solo: { name: 'Indie Solo Tier', price: 12 },
      academic_tier: { name: 'Academic Researcher Tier', price: 29 },
    };

    if (!planPrices[planId]) {
      res.status(400).json({ error: `Invalid plan_id '${planId}'. Allowed: indie_solo, academic_tier` });
      return;
    }

    if (production) { res.status(503).json({ error: 'Live Stripe checkout is not configured' }); return; }
    const sessionId = `cs_test_${crypto.randomBytes(16).toString('hex')}`;
    const checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;

    recordLog(
      'INFO',
      'STRIPE_CHECKOUT_CREATED',
      200,
      `Created Stripe checkout session ${sessionId} for user #${userId} (${planId}) with client_reference_id='${userId}'`
    );

    res.json({
      session_id: sessionId,
      checkout_url: checkoutUrl,
      plan_id: planId,
      plan_name: planPrices[planId].name,
      amount_usd: planPrices[planId].price,
      user_id: userId,
    });
  });

  // POST /api/v1/billing/webhooks/stripe
  app.post('/api/v1/billing/webhooks/stripe', async (req, res) => {
    if (!Buffer.isBuffer(req.body)) { res.sendStatus(400); return; }
    try {
      res.sendStatus(await customerBilling.webhook(req.body, req.header('Stripe-Signature') || ''));
    } catch {
      res.sendStatus(502);
    }
  });

  // ==========================================================================
  // PHASE 3: ZENODO ACADEMIC DOI MINTING
  // ==========================================================================

  // POST /api/v1/academic/doi/mint
  app.post('/api/v1/academic/doi/mint', (req: Request, res: Response) => {
    const repoId = Number(req.body?.repo_id);
    const repo = db.repositories.find((r) => r.id === repoId || r.forgejo_repo_id === repoId);
    if (!repo) {
      res.status(404).json({ error: `Repository '${repoId}' not found.` });
      return;
    }

    const title = String(req.body?.title || `${repo.full_name} Research Code Archive`);
    const creatorName = String(req.body?.creator_name || 'Elena Rostova');
    const creatorAffiliation = String(req.body?.creator_affiliation || 'LaunchPadre Research Lab');
    const commitSha = String(req.body?.commit_sha || repo.head_commit_sha || '91b7e4d20a8c3f567890123456789abcdef98765');

    db.counters.doiId += 1;
    const depositionId = String(Math.floor(Math.random() * 9000000 + 1000000));
    const doi = `10.5281/zenodo.${depositionId}`;
    const doiUrl = `https://doi.org/${doi}`;
    const badgeUrl = `https://zenodo.org/badge/DOI/${doi}.svg`;
    const archiveName = `${repo.name.replace(/[^a-z0-9_-]+/gi, '_')}_${commitSha.slice(0, 8)}.zip`;

    const newDoiRecord: AcademicDoiRow = {
      id: db.counters.doiId,
      repository_id: repo.id,
      commit_sha: commitSha,
      deposition_id: depositionId,
      doi,
      doi_url: doiUrl,
      badge_url: badgeUrl,
      title,
      archive_filename: archiveName,
      archive_size_bytes: Math.floor(Math.random() * 400000 + 150000),
      creator_name: creatorName,
      creator_affiliation: creatorAffiliation,
      minted_at: formatLocalIsoOffset(new Date()),
    };

    db.academic_dois.unshift(newDoiRecord);

    recordLog(
      'INFO',
      'ZENODO_DOI_MINTED',
      201,
      `Minted permanent academic DOI: ${doi} for ${repo.full_name} at commit ${commitSha.slice(0, 8)}`
    );

    res.status(201).json({
      ...newDoiRecord,
      forgejo_repo_id: repo.forgejo_repo_id,
    });
  });

  // GET /api/v1/academic/doi/:repo_id
  app.get('/api/v1/academic/doi/:repo_id', (req: Request, res: Response) => {
    const repoId = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.id === repoId || r.forgejo_repo_id === repoId);
    if (!repo) {
      res.status(404).json({ error: `Repository '${repoId}' not found.` });
      return;
    }

    const dois = db.academic_dois
      .filter((d) => d.repository_id === repo.id)
      .map((d) => ({ ...d, forgejo_repo_id: repo.forgejo_repo_id }));

    res.json(dois);
  });

  // ==========================================================================
  // PHASE 2: PANIC ROOM WITH UNBORN HEAD RESILIENCY PATCH
  // ==========================================================================

  // POST /api/v1/panic/snapshots
  app.post('/api/v1/panic/snapshots', async (req: Request, res: Response) => {
    const repoIdParam = Number(req.body?.repo_id);
    const customSnapshotName = String(req.body?.snapshot_name || '').trim();
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoIdParam || r.id === repoIdParam);

    if (!repo) {
      res.status(404).json({ error: `Repository '${repoIdParam}' not found.` });
      return;
    }

    const releaseLock = await acquireRepoLock(repo.id);

    try {
      // TASK 1: UNBORN HEAD SYSTEM RESILIENCY PATCH
      if (repo.is_unborn_head || !repo.head_commit_sha) {
        db.counters.commitId += 1;
        const initSha = '01a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f901';
        const initCommit: CommitRow = {
          id: db.counters.commitId,
          repository_id: repo.id,
          commit_sha: initSha,
          message: 'Initial empty commit for LaunchPadre snapshot tracking verification\ntracker: .launchpadre_init staged',
          author_name: 'LaunchPadre System Guard',
          author_email: 'guard@launchpadre.local',
          committed_at: formatLocalIsoOffset(new Date()),
          ingested_at: formatLocalIsoOffset(new Date()),
        };
        db.commits.unshift(initCommit);
        repo.head_commit_sha = initSha;
        repo.is_unborn_head = false;
        repo.updated_at = formatLocalIsoOffset(new Date());

        recordLog(
          'INFO',
          'UNBORN_HEAD_RESILIENCY_TRIGGERED',
          200,
          `Patched unborn HEAD for repository #${repo.forgejo_repo_id}: staged .launchpadre_init and committed baseline ${initSha.slice(0, 8)}`
        );
      }

      const sanitized = sanitizeSnapshotName(customSnapshotName);
      const tagName = `panic_room_launchpadre_${sanitized}`;
      const nowIso = formatLocalIsoOffset(new Date());

      const snapshotRecord: PanicSnapshot = {
        id: `ps_${Date.now()}`,
        repository_id: repo.id,
        forgejo_repo_id: repo.forgejo_repo_id,
        tag_name: tagName,
        sanitized_name: sanitized,
        target_commit_sha: repo.head_commit_sha,
        commit_message: 'Current HEAD Snapshot checkpoint',
        author_name: 'LaunchPadre Guard',
        author_email: 'guard@launchpadre.local',
        created_at: nowIso,
        is_head_commit: true,
        message: req.body?.message,
      };

      const existingIdx = db.panic_snapshots.findIndex((s) => s.repository_id === repo.id && s.tag_name === tagName);
      if (existingIdx >= 0) {
        db.panic_snapshots[existingIdx] = snapshotRecord;
      } else {
        db.panic_snapshots.unshift(snapshotRecord);
      }

      res.status(201).json({
        status: 'created',
        repository_id: repo.id,
        forgejo_repo_id: repo.forgejo_repo_id,
        tag_name: snapshotRecord.tag_name,
        sanitized_name: snapshotRecord.sanitized_name,
        target_commit_sha: snapshotRecord.target_commit_sha,
        commit_message: snapshotRecord.commit_message,
        author_name: snapshotRecord.author_name,
        author_email: snapshotRecord.author_email,
        created_at: snapshotRecord.created_at,
        is_head_commit: true,
      });
    } finally {
      releaseLock();
    }
  });

  // POST /api/v1/panic/rollback
  app.post('/api/v1/panic/rollback', async (req: Request, res: Response) => {
    const repoIdParam = Number(req.body?.repo_id);
    const targetSnapshotName = String(req.body?.snapshot_name || '').trim();
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoIdParam || r.id === repoIdParam);

    if (!repo) {
      res.status(404).json({ error: `Repository '${repoIdParam}' not found.` });
      return;
    }

    const releaseLock = await acquireRepoLock(repo.id);

    try {
      const sanitized = sanitizeSnapshotName(targetSnapshotName);
      const tagName = `panic_room_launchpadre_${sanitized}`;
      const snapshot = db.panic_snapshots.find(
        (s) => s.repository_id === repo.id && (s.tag_name === tagName || s.sanitized_name === sanitized)
      );

      if (!snapshot) {
        res.status(404).json({ error: `Snapshot '${tagName}' not found.` });
        return;
      }

      const previousHeadSha = repo.head_commit_sha;
      repo.head_commit_sha = snapshot.target_commit_sha;
      repo.updated_at = formatLocalIsoOffset(new Date());

      const purgedFiles = db.untracked_slop.filter((s) => s.repository_id === repo.id).map((s) => s.file_path);
      db.untracked_slop = db.untracked_slop.filter((s) => s.repository_id !== repo.id);

      recordLog(
        'WARNING',
        'EMERGENCY_ROLLBACK_EXECUTED',
        200,
        `Hard reset repo #${repo.forgejo_repo_id} to ${snapshot.target_commit_sha.slice(0, 8)} (${snapshot.tag_name}). Purged ${purgedFiles.length} file(s) via git clean -fd.`
      );

      res.json({
        status: 'rolled_back',
        repository_id: repo.id,
        forgejo_repo_id: repo.forgejo_repo_id,
        tag_name: snapshot.tag_name,
        target_commit_sha: snapshot.target_commit_sha,
        previous_head_sha: previousHeadSha,
        purged_untracked_count: purgedFiles.length,
        purged_entries: purgedFiles,
        executed_at: formatLocalIsoOffset(new Date()),
        repository_path: `/var/git/repositories/${repo.full_name.replace('/', '_')}`,
      });
    } finally {
      releaseLock();
    }
  });

  // GET /api/v1/panic/snapshots/:repo_id
  app.get('/api/v1/panic/snapshots/:repo_id', (req: Request, res: Response) => {
    const repoIdParam = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoIdParam || r.id === repoIdParam);
    if (!repo) {
      res.status(404).json({ error: 'Repo not found' });
      return;
    }
    const snapshots = db.panic_snapshots.filter((s) => s.repository_id === repo.id);
    res.json({ total_snapshots: snapshots.length, snapshots });
  });

  // POST /api/v1/panic/slop/generate
  app.post('/api/v1/panic/slop/generate', (req: Request, res: Response) => {
    const repoId = Number(req.body?.repo_id) || 1;
    const repo = db.repositories.find((r) => r.id === repoId || r.forgejo_repo_id === repoId) || db.repositories[0];
    const pathName = `src/broken_ai_slop_${Date.now().toString().slice(-4)}.py`;
    const slop: UntrackedSlopItem = {
      id: `slop_${Date.now()}`,
      repository_id: repo.id,
      file_path: pathName,
      size_bytes: 4200,
      created_by_slop: 'Malfunctioning assistant loop',
      generated_at: formatLocalIsoOffset(new Date()),
    };
    db.untracked_slop.unshift(slop);
    res.json({ status: 'slop_generated', file: pathName });
  });

  // Test probe
  app.post('/api/v1/sovereignty/test-probe', (req: Request, res: Response) => {
    const agent = String(req.body?.user_agent || '').toLowerCase().trim();
    let matched: string | null = null;
    for (const s of BANNED_AI_SCRAPERS) {
      if (agent.includes(s)) {
        matched = s;
        break;
      }
    }
    if (matched) {
      res.status(403).json({
        decision: 'BLOCKED',
        status_code: 403,
        matched_signature: matched,
        message: `403 Forbidden: AI scraper intercepted (${matched})`,
        injected_headers: { 'X-Robots-Tag': 'noindex, nofollow, noarchive' },
      });
      return;
    }
    res.json({
      decision: 'ALLOWED',
      status_code: 200,
      matched_signature: null,
      message: 'Legitimate developer client authenticated.',
      injected_headers: { 'X-Robots-Tag': 'noindex, nofollow, noarchive' },
    });
  });

  // Phase 1: Webhooks sign preview
  app.post('/api/v1/webhooks/sign-preview', (req: Request, res: Response) => {
    if (production) { res.status(404).end(); return; }
    const raw = typeof req.body?.rawPayload === 'string' ? req.body.rawPayload : JSON.stringify(req.body?.payload || {});
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(Buffer.from(raw)).digest('hex');
    res.json({ signature: sig });
  });

  // Phase 1: Ingestion
  app.post('/api/v1/webhooks/git-core', (req: Request, res: Response) => {
    const sig = req.header('X-Gitea-Signature');
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    if (!sig) {
      res.status(401).json({ error: 'Missing signature' });
      return;
    }
    const digest = crypto.createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
    const normalizedSig = sig.toLowerCase().replace(/^sha256=/, '');
    if (!/^[a-f0-9]{64}$/.test(normalizedSig) || !crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(normalizedSig))) {
      res.status(401).json({ error: 'Signature mismatch' });
      return;
    }
    let payload: any;
    try { payload = JSON.parse(raw.toString('utf-8')); } catch { res.status(400).json({ error: 'Invalid JSON' }); return; }
    res.json({ status: 'committed', repository_id: payload.repository?.id, processed_commits: payload.commits?.length || 0 });
  });

  // Phase 1: Kanban tasks
  app.get('/api/v1/repositories/:repo_id/tasks', (req: Request, res: Response) => {
    const repoId = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoId || r.id === repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repo not found' });
      return;
    }
    const repoTasks = db.tasks.filter((t) => t.repository_id === repo.id).map((t) => hydrateTask(t, db));
    res.json({
      repository_id: repo.id,
      forgejo_repo_id: repo.forgejo_repo_id,
      repository_name: repo.full_name,
      todo: repoTasks.filter((t) => t.status === 'todo'),
      in_progress: repoTasks.filter((t) => t.status === 'in_progress'),
      done: repoTasks.filter((t) => t.status === 'done'),
    });
  });

  // PATCH /api/v1/tasks/:task_id/status
  app.patch('/api/v1/tasks/:task_id/status', (req: Request, res: Response) => {
    const task = db.tasks.find((t) => t.id === Number(req.params.task_id));
    if (task) {
      task.status = req.body?.status;
      res.json(hydrateTask(task, db));
    } else {
      res.status(404).json({ error: 'Task not found' });
    }
  });

  // Targeted Endpoints for Clean Partial Reads
  app.get('/api/v1/repositories', (_req: Request, res: Response) => {
    res.json(db.repositories);
  });

  app.get('/api/v1/repositories/:repo_id', (req: Request, res: Response) => {
    const repoId = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoId || r.id === repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repo not found' });
      return;
    }
    res.json(repo);
  });

  app.get('/api/v1/repositories/:repo_id/dois', (req: Request, res: Response) => {
    const repoId = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoId || r.id === repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repo not found' });
      return;
    }
    const dois = db.academic_dois.filter((d) => d.repository_id === repo.id);
    res.json(dois);
  });

  app.get('/api/v1/repositories/:repo_id/slop', (req: Request, res: Response) => {
    const repoId = Number(req.params.repo_id);
    const repo = db.repositories.find((r) => r.forgejo_repo_id === repoId || r.id === repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repo not found' });
      return;
    }
    const slop = db.untracked_slop.filter((s) => s.repository_id === repo.id);
    res.json(slop);
  });

  app.get('/api/v1/billing/subscription', (_req: Request, res: Response) => {
    res.json(db.users[0] || null);
  });

  app.get('/api/v1/sovereignty/stats', (_req: Request, res: Response) => {
    const blockedCount = scraperProbeRecords.filter((p) => p.status === 'intercepted_403').length;
    res.json({
      blocked_count: blockedCount,
      recent_probes: scraperProbeRecords.slice(0, 20),
      banned_signatures: BANNED_AI_SCRAPERS,
    });
  });

  // Async file cache to prevent blocking event loop on disk reads
  const serverFileCache = new Map<string, { mtimeMs: number; content: string }>();
  async function getAsyncFile(fileName: string): Promise<string> {
    const safe = path.basename(fileName);
    const p = path.join(__dirname, 'backend_python', safe);
    try {
      const stat = await fs.promises.stat(p);
      const cached = serverFileCache.get(safe);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached.content;
      }
      const content = await fs.promises.readFile(p, 'utf-8');
      serverFileCache.set(safe, { mtimeMs: stat.mtimeMs, content });
      return content;
    } catch {
      return '';
    }
  }

  // On-demand async source file endpoint with mtime caching
  app.get('/api/v1/source/:filename', async (req: Request, res: Response) => {
    const fileName = req.params.filename;
    const content = await getAsyncFile(fileName);
    if (!content) {
      res.status(404).json({ error: `File '${fileName}' not found` });
      return;
    }
    res.json({ filename: fileName, content });
  });

  // Full state query (Non-blocking async)
  app.get('/api/v1/state', async (req: Request, res: Response) => {
    const includeFiles = req.query.include_files === 'true';
    const sourceFiles: Record<string, string> = {};
    if (includeFiles) {
      const files = ['main.py', 'models.py', 'panic_room.py', 'billing.py', 'zenodo.py', 'middleware.py', 'schema.sql', 'requirements.txt'];
      for (const f of files) {
        sourceFiles[f] = await getAsyncFile(f);
      }
    }

    res.json({
      users: db.users,
      repositories: db.repositories,
      tasks: db.tasks.map((t) => hydrateTask(t, db)),
      commits: db.commits,
      task_commit_links: db.task_commit_links,
      academic_dois: db.academic_dois,
      panic_snapshots: db.panic_snapshots,
      untracked_slop: db.untracked_slop,
      scraper_probes: scraperProbeRecords,
      audit_logs: auditLogs,
      source_files: sourceFiles,
    });
  });

  // State reset
  app.post('/api/v1/state/reset', (_req: Request, res: Response) => {
    if (production) { res.status(403).json({ error: 'Reset disabled in production' }); return; }
    db = createInitialStore();
    res.json({ status: 'reset' });
  });

  app.get(['/terms', '/privacy'], (req: Request, res: Response) => {
    res.type('html').send(legalPages[req.path === '/terms' ? 'terms' : 'privacy']);
  });

  // Unknown API/auth routes always return JSON 404 instead of SPA HTML
  app.all('/api/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });
  app.all('/auth/*', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  let viteServer: Awaited<ReturnType<typeof createViteServer>> | null = null;
  const shouldAttachVite = options.attachVite ?? !production;

  if (shouldAttachVite) {
    viteServer = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(viteServer.middlewares);
    app.use('*', async (req: Request, res: Response, next: NextFunction) => {
      const url = req.originalUrl;
      try {
        const indexPath = path.resolve(__dirname, 'index.html');
        let template = await fs.promises.readFile(indexPath, 'utf-8');
        template = await viteServer!.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e) {
        next(e);
      }
    });
  } else if (production) {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  // Centralized Express error handler (malformed JSON, payload limits, unexpected faults)
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Request payload too large' });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON body' });
      return;
    }
    console.error('Unhandled server error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  async function close() {
    if (viteServer) {
      await viteServer.close();
      viteServer = null;
    }
    workspaceDatabase.close();
  }

  return { app, database: workspaceDatabase, close };
}

async function startServer() {
  const { app, close } = await createApp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`LaunchPadre Server listening on http://0.0.0.0:${PORT} (${process.env.NODE_ENV || 'development'})`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down LaunchPadre cleanly...`);
    server.close(async () => {
      try {
        await close();
      } catch (error) {
        console.error('Error closing resources:', error);
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isDirectEntry =
  Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  startServer().catch((error) => {
    console.error('Failed to start LaunchPadre:', error);
    process.exit(1);
  });
}
