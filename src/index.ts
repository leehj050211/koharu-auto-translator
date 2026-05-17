import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import chokidar from 'chokidar';
import { extractCbz, buildCbz, extractImagesFromZip, optimizeImages } from './cbz.js';
import { KoharuClient } from './koharu.js';
import { Database } from './db.js';

const DEFAULT_PIPELINE_STEPS = [
  'pp-doclayout-v3',
  'comic-text-detector-seg',
  'speech-bubble-segmentation',
  'yuzumarker-font-detection',
  'paddle-ocr-vl-1.5',
  'llm',
  'lama-manga',
  'koharu-renderer',
];

interface Config {
  inputDir: string;
  outputDir: string;
  koharuUrl: string;
  modelId: string;
  providerId: string;
  targetLanguage: string;
  systemPrompt: string;
  defaultFont: string;
  readingOrder: string;
  pipelineSteps: string[];
  webpQuality: number;
  watch: boolean;
  timeoutMs: number;
}

function parseArgs(): Config {
  const args = process.argv.slice(2).filter(a => !a.startsWith('-'));
  const watch = process.argv.includes('--watch') || process.argv.includes('-w') || process.env.WATCH_INPUT_DIR === 'true';
  const inputDir = args[0] || process.env.INPUT_DIR || './input';
  const outputDir = args[1] || process.env.OUTPUT_DIR || './output';

  return {
    inputDir: path.resolve(inputDir),
    outputDir: path.resolve(outputDir),
    koharuUrl: process.env.KOHARU_URL!,
    modelId: process.env.KOHARU_MODEL_ID!,
    providerId: process.env.KOHARU_PROVIDER_ID!,
    targetLanguage: 'ko-KR',
    systemPrompt: process.env.KOHARU_SYSTEM_PROMPT!,
    defaultFont: process.env.KOHARU_DEFAULT_FONT!,
    readingOrder: process.env.KOHARU_READING_ORDER!,
    pipelineSteps: DEFAULT_PIPELINE_STEPS,
    webpQuality: parseInt(process.env.OUTPUT_WEBP_QUALITY!),
    watch,
    timeoutMs: parseInt(process.env.KOHARU_TIMEOUT_MS! || String(30 * 60 * 1000))
  };
}

async function main() {
  const config = parseArgs();
  const databaseUrl = process.env.DATABASE_URL!;
  const db = new Database(databaseUrl);

  console.log('=== Koharu Auto Translator ===');
  console.log(`Input:           ${config.inputDir}`);
  console.log(`Output:          ${config.outputDir}`);
  console.log(`Koharu:          ${config.koharuUrl}`);
  console.log(`Model:           ${config.modelId} (${config.providerId})`);
  console.log(`Target Language: ${config.targetLanguage}`);
  console.log(`Mode:            ${config.watch ? 'Watch' : 'Batch'}`);
  console.log(`DB:              ${databaseUrl.replace(/\/\/[^:]+:[^@]+@/, '//***:***@')}`);
  console.log();

  if (!fs.existsSync(config.inputDir)) {
    console.error(`Input directory not found: ${config.inputDir}`);
    process.exit(1);
  }

  await db.initialize();
  console.log('Database ready.');

  const client = new KoharuClient(config.koharuUrl);

  console.log('Waiting for Koharu server...');
  await client.waitForBootstrap();
  console.log('Koharu server ready.');

  console.log('Loading LLM model...');
  await client.loadLlm(config.modelId, config.providerId);
  console.log('LLM model loaded.');

  try {
    // Initial scan: process existing CBZ files
    await processExistingFiles(db, client, config);

    if (config.watch) {
      await startWatcher(db, client, config);
    }
  } finally {
    if (!config.watch) {
      await db.close();
    }
  }
}

async function processExistingFiles(db: Database, client: KoharuClient, config: Config): Promise<void> {
  const seriesDirs = fs
    .readdirSync(config.inputDir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .sort();

  if (seriesDirs.length === 0) {
    console.log('No manga series found in input directory.');
    return;
  }

  let totalChapters = 0;
  let completedChapters = 0;
  let skippedChapters = 0;
  let failedChapters = 0;

  for (const seriesName of seriesDirs) {
    const seriesInputDir = path.join(config.inputDir, seriesName);
    const title = await db.ensureTitle(seriesName);
    const seriesOutputDir = path.join(config.outputDir, title);

    const cbzFiles = fs
      .readdirSync(seriesInputDir)
      .filter(f => f.toLowerCase().endsWith('.cbz'))
      .sort();

    if (cbzFiles.length === 0) {
      console.log(`No CBZ files in ${seriesName}, skipping.`);
      continue;
    }

    totalChapters += cbzFiles.length;
    console.log(`\n[${seriesName}${seriesName !== title ? ` → ${title}` : ''}] ${cbzFiles.length} chapter(s)`);

    for (const cbzFile of cbzFiles) {
      const cbzPath = path.join(seriesInputDir, cbzFile);
      try {
        const result = await processSingleCbz(db, client, config, cbzPath);
        if (result === 'skipped') {
          skippedChapters++;
        } else {
          completedChapters++;
        }
      } catch (e) {
        failedChapters++;
        console.error(`  Failed: ${cbzFile} - ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  console.log(`\n=== Initial Scan Complete ===`);
  console.log(`Translated: ${completedChapters}/${totalChapters}`);
  if (skippedChapters > 0) console.log(`Skipped: ${skippedChapters}`);
  if (failedChapters > 0) console.log(`Failed: ${failedChapters}`);
}

async function startWatcher(db: Database, client: KoharuClient, config: Config): Promise<void> {
  const pendingFiles: string[] = [];
  let processing = false;
  let shuttingDown = false;

  const watcher = chokidar.watch(config.inputDir, {
    ignoreInitial: true,
    ignored: (filePath: string, stats?: fs.Stats) => {
      if (stats?.isFile()) return !filePath.toLowerCase().endsWith('.cbz');
      return false;
    },
    awaitWriteFinish: {
      stabilityThreshold: 5000,
      pollInterval: 1000,
    },
    persistent: true,
  });

  watcher.on('add', (filePath: string) => {
    console.log(`\n  New file detected: ${filePath}`);
    pendingFiles.push(filePath);
    processQueue();
  });

  watcher.on('ready', () => {
    console.log('\nWatching for new files...');
  });

  async function processQueue() {
    if (processing || shuttingDown) return;
    processing = true;

    while (pendingFiles.length > 0 && !shuttingDown) {
      const cbzPath = pendingFiles.shift()!;
      try {
        const result = await processSingleCbz(db, client, config, cbzPath);
        if (result === 'skipped') {
          console.log(`  Skipped (already translated): ${path.basename(cbzPath)}`);
        }
      } catch (e) {
        console.error(`  Failed: ${path.basename(cbzPath)} - ${e instanceof Error ? e.message : e}`);
      }
    }

    processing = false;
  }

  // Graceful shutdown
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nShutting down...');
    await watcher.close();
    // Wait for current processing to finish
    while (processing) {
      await new Promise(r => setTimeout(r, 500));
    }
    await db.close();
    console.log('Stopped.');
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Keep process alive
  await new Promise(() => {});
}

type ProcessResult = 'translated' | 'skipped';

async function processSingleCbz(
  db: Database,
  client: KoharuClient,
  config: Config,
  cbzPath: string,
): Promise<ProcessResult> {
  const seriesName = path.basename(path.dirname(cbzPath));
  const cbzFile = path.basename(cbzPath);
  const title = await db.ensureTitle(seriesName);
  const outputCbzPath = path.join(config.outputDir, title, cbzFile);
  const chapterName = path.basename(cbzFile, '.cbz');

  const existingJob = await db.getJob(title, cbzFile);
  if (existingJob?.status === 'completed') {
    return 'skipped';
  }

  if (existingJob?.status === 'translating') {
    console.log(`  Previous run interrupted: ${cbzFile}`);
    await cancelRunningOperation(client, existingJob.operationId);
  }

  console.log(`\n  Translating: ${cbzFile}`);

  await db.upsertJob(title, cbzFile, 'translating');
  await translateChapter(client, config, cbzPath, outputCbzPath, `${title} - ${chapterName}`,
    async (operationId) => {
      await db.upsertJob(title, cbzFile, 'translating', { operationId });
    },
  );
  await db.upsertJob(title, cbzFile, 'completed');
  console.log(`  Done: ${cbzFile}`);
  return 'translated';
}

async function cancelRunningOperation(client: KoharuClient, operationId: string | null): Promise<void> {
  if (!operationId) return;
  const status = await client.getOperationStatus(operationId);
  if (status === 'running') {
    console.log(`    Cancelling running Koharu operation: ${operationId}`);
    await client.cancelOperation(operationId);
  }
}

async function translateChapter(
  client: KoharuClient,
  config: Config,
  cbzPath: string,
  outputCbzPath: string,
  projectName: string,
  onPipelineStarted?: (operationId: string) => Promise<void>,
): Promise<void> {
  const { images, comicInfo } = extractCbz(cbzPath);
  console.log(`    Extracted ${images.length} page(s)`);

  const projectId = await client.createProject(projectName);
  await client.openProject(projectId);
  console.log(`    Project created: ${projectId}`);

  try {
    await client.uploadPages(images);
    console.log('    Pages uploaded');

    const operationId = await client.runPipeline({
      steps: config.pipelineSteps,
      targetLanguage: config.targetLanguage,
      systemPrompt: config.systemPrompt,
      defaultFont: config.defaultFont,
      readingOrder: config.readingOrder,
    });
    console.log(`    Pipeline started: ${operationId}`);

    if (onPipelineStarted) await onPipelineStarted(operationId);

    await client.waitForOperation(operationId, config.timeoutMs);
    console.log('    Pipeline completed');

    const { buffer: exportBuffer, contentType } = await client.exportRendered();
    console.log(`    Exported (${contentType}, ${formatBytes(exportBuffer.length)})`);

    let translatedImages = processExport(exportBuffer, contentType);
    translatedImages = await optimizeImages(translatedImages, config.webpQuality);
    const totalSize = translatedImages.reduce((sum, img) => sum + img.data.length, 0);
    console.log(`    Optimized: ${translatedImages.length} page(s), ${formatBytes(totalSize)}`);

    buildCbz(translatedImages, comicInfo, outputCbzPath);
    console.log(`    Saved: ${outputCbzPath}`);
  } finally {
    await client.closeProject();
  }
}

function processExport(buffer: Buffer, contentType: string): { name: string; data: Buffer }[] {
  if (contentType.includes('zip')) {
    return extractImagesFromZip(buffer);
  }
  const ext = contentType.includes('png') ? '.png' : contentType.includes('webp') ? '.webp' : '.jpg';
  return [{ name: `001${ext}`, data: buffer }];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

main().catch(console.error);
