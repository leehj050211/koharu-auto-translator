import { boolean, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const mangaTitles = pgTable(
  'manga_titles',
  {
    id: serial('id').primaryKey(),
    sourceName: text('source_name').notNull(),
    title: text('title').notNull(),
    confirmed: boolean('confirmed').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('manga_titles_source_uniq').on(table.sourceName)],
);

export const translationJobs = pgTable(
  'translation_jobs',
  {
    id: serial('id').primaryKey(),
    title: text('title').notNull(),
    chapterFile: text('chapter_file').notNull(),
    status: text('status').notNull().default('pending'),
    operationId: text('operation_id'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('translation_jobs_uniq').on(table.title, table.chapterFile)],
);
