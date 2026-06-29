import path from 'path';

const POLL_INTERVAL = 3000;
const LLM_POLL_INTERVAL = 2000;

export interface PipelineConfig {
  steps: string[];
  targetLanguage: string;
  systemPrompt: string;
  defaultFont: string;
  readingOrder: string;
}

export interface KoharuConfig {
  pipeline: {
    detector: string;
    font_detector: string;
    segmenter: string;
    bubble_segmenter: string;
    ocr: string;
    translator: string;
    inpainter: string;
    renderer: string;
  };
}

// Pipeline 실행 순서 (detector → segmenter → bubble_segmenter → font_detector → ocr → translator → inpainter → renderer)
const PIPELINE_STEP_KEYS: (keyof KoharuConfig['pipeline'])[] = [
  'detector',
  'segmenter',
  'bubble_segmenter',
  'font_detector',
  'ocr',
  'translator',
  'inpainter',
  'renderer',
];

export class KoharuClient {
  private baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async waitForBootstrap(maxWaitMs = 120000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      try {
        const res = await fetch(`${this.baseUrl}/api/v1/meta`);
        if (res.ok) return;
      } catch {
        // server not reachable yet
      }
      await sleep(POLL_INTERVAL);
    }
    throw new Error('Koharu server not ready after waiting');
  }

  async getConfig(): Promise<KoharuConfig> {
    const res = await fetch(`${this.baseUrl}/api/v1/config`);
    if (!res.ok) throw new Error(`Get config failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as KoharuConfig;
  }

  /**
   * /api/v1/config 의 pipeline 설정을 실행 순서에 맞춰 steps 배열로 변환한다.
   */
  async getPipelineSteps(): Promise<string[]> {
    const config = await this.getConfig();
    return PIPELINE_STEP_KEYS
      .map(key => config.pipeline?.[key])
      .filter((v): v is string => typeof v === 'string' && v.length > 0);
  }

  async createProject(name: string): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`Create project failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.id;
  }

  async openProject(id: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v1/projects/current`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) throw new Error(`Open project failed: ${res.status} ${await res.text()}`);
  }

  async uploadPages(images: { name: string; data: Buffer }[]): Promise<void> {
    const form = new FormData();
    for (const img of images) {
      const ext = path.extname(img.name).toLowerCase();
      const mimeType =
        ext === '.png' ? 'image/png'
        : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif'
        : 'image/jpeg';
      const file = new File([new Uint8Array(img.data)], img.name, { type: mimeType });
      form.append('file[]', file);
    }

    const res = await fetch(`${this.baseUrl}/api/v1/pages`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) throw new Error(`Upload pages failed: ${res.status} ${await res.text()}`);
  }

  async loadLlm(modelId: string, providerId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v1/llm/current`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: { kind: 'provider', modelId, providerId }
      }),
    });
    // 204 = load task queued successfully
    if (!res.ok && res.status !== 204) {
      throw new Error(`Load LLM failed: ${res.status} ${await res.text()}`);
    }

    const maxWait = 180000;
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      try {
        const stateRes = await fetch(`${this.baseUrl}/api/v1/llm/current`);
        if (stateRes.ok) {
          const state = await stateRes.json();
          if (state.status === 'ready') return;
          if (state.status === 'error') throw new Error(`LLM load error: ${state.error}`);
        }
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('LLM load error')) throw e;
      }
      await sleep(LLM_POLL_INTERVAL);
    }
    throw new Error('LLM not ready after timeout');
  }

  async runPipeline(config: PipelineConfig): Promise<string> {
    const res = await fetch(`${this.baseUrl}/api/v1/pipelines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    if (!res.ok) throw new Error(`Run pipeline failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return data.operationId;
  }

  async waitForOperation(operationId: string, timeoutMs: number): Promise<void> {
    const start = Date.now();
    let everSeen = false;

    while (Date.now() - start < timeoutMs) {
      try {
        const res = await fetch(`${this.baseUrl}/api/v1/operations`);
        if (res.ok) {
          const ops = (await res.json())?.operations;
          if (Array.isArray(ops)) {
            const op = ops.find((o: any) => o.id === operationId);
            if (op) {
              everSeen = true;
              if (op.status === 'completed') return;
              if (op.status === 'failed') throw new Error(`Pipeline failed: ${op.error || 'unknown'}`);
            } else if (everSeen) {
              // Was in the list, now removed = completed
              return;
            }
          }
        }
      } catch (e) {
        if (e instanceof Error && e.message.startsWith('Pipeline failed')) throw e;
      }
      await sleep(POLL_INTERVAL);
    }
    throw new Error('Pipeline timeout');
  }

  async exportRendered(): Promise<{ buffer: Buffer; contentType: string }> {
    const res = await fetch(`${this.baseUrl}/api/v1/projects/current/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'rendered' }),
    });
    if (!res.ok) throw new Error(`Export failed: ${res.status} ${await res.text()}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get('content-type') || '';
    return { buffer, contentType };
  }

  async getOperationStatus(operationId: string): Promise<string | null> {
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/operations`);
      if (!res.ok) return null;
      const data = await res.json();
      const ops = data?.operations ?? [];
      const op = ops.find((o: any) => o.id === operationId);
      return op?.status ?? null;
    } catch {
      return null;
    }
  }

  async cancelOperation(operationId: string): Promise<void> {
    await fetch(`${this.baseUrl}/api/v1/operations/${operationId}`, { method: 'DELETE' });
  }

  async closeProject(): Promise<void> {
    await fetch(`${this.baseUrl}/api/v1/projects/current`, { method: 'DELETE' });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
