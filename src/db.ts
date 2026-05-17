import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { eq, and, sql } from 'drizzle-orm';
import { translationJobs, mangaTitles } from './schema.js';

export type JobStatus = 'pending' | 'translating' | 'completed' | 'failed';

export interface TranslationJob {
  status: JobStatus;
  operationId: string | null;
}

const INIT_MANGA_TITLES = sql`
  CREATE TABLE IF NOT EXISTS manga_titles (
    id SERIAL PRIMARY KEY,
    source_name TEXT NOT NULL,
    title TEXT NOT NULL,
    confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

const MANGA_TITLES_UNIQUE_INDEX = sql`
  CREATE UNIQUE INDEX IF NOT EXISTS manga_titles_source_uniq ON manga_titles (source_name)
`;

const INIT_TRANSLATION_JOBS = sql`
  CREATE TABLE IF NOT EXISTS translation_jobs (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    chapter_file TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    operation_id TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

const TRANSLATION_JOBS_UNIQUE_INDEX = sql`
  CREATE UNIQUE INDEX IF NOT EXISTS translation_jobs_uniq ON translation_jobs (title, chapter_file)
`;

export class Database {
  private client: ReturnType<typeof postgres>;
  private db: ReturnType<typeof drizzle>;

  constructor(connectionString: string) {
    this.client = postgres(connectionString);
    this.db = drizzle(this.client);
  }

  async initialize(): Promise<void> {
    await this.db.execute(INIT_MANGA_TITLES);
    await this.db.execute(MANGA_TITLES_UNIQUE_INDEX);
    await this.db.execute(INIT_TRANSLATION_JOBS);
    await this.db.execute(TRANSLATION_JOBS_UNIQUE_INDEX);
  }

  async getTitle(sourceName: string): Promise<{ title: string; confirmed: boolean } | null> {
    const rows = await this.db
      .select({ title: mangaTitles.title, confirmed: mangaTitles.confirmed })
      .from(mangaTitles)
      .where(eq(mangaTitles.sourceName, sourceName));

    if (rows.length === 0) return null;
    return {
      title: rows[0].title,
      confirmed: rows[0].confirmed,
    };
  }

  async ensureTitle(sourceName: string): Promise<string> {
    const existing = await this.getTitle(sourceName);
    if (existing) return existing.title;

    await this.db.insert(mangaTitles).values({ sourceName, title: sourceName, confirmed: false });
    return sourceName;
  }

  async setTitle(sourceName: string, title: string): Promise<void> {
    await this.db
      .insert(mangaTitles)
      .values({ sourceName, title, confirmed: true })
      .onConflictDoUpdate({
        target: [mangaTitles.sourceName],
        set: { title, confirmed: true, updatedAt: sql`NOW()` },
      });
  }

  async getJob(title: string, chapterFile: string): Promise<TranslationJob | null> {
    const rows = await this.db
      .select({ status: translationJobs.status, operationId: translationJobs.operationId })
      .from(translationJobs)
      .where(and(eq(translationJobs.title, title), eq(translationJobs.chapterFile, chapterFile)));

    if (rows.length === 0) return null;
    return {
      status: rows[0].status as JobStatus,
      operationId: rows[0].operationId,
    };
  }

  async upsertJob(
    title: string,
    chapterFile: string,
    status: JobStatus,
    opts?: { operationId?: string; errorMessage?: string },
  ): Promise<void> {
    await this.db
      .insert(translationJobs)
      .values({
        title,
        chapterFile,
        status,
        operationId: opts?.operationId ?? null,
        errorMessage: opts?.errorMessage ?? null,
      })
      .onConflictDoUpdate({
        target: [translationJobs.title, translationJobs.chapterFile],
        set: {
          status,
          operationId: opts?.operationId ?? null,
          errorMessage: opts?.errorMessage ?? null,
          updatedAt: sql`NOW()`,
        },
      });
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}
