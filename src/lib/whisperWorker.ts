/// <reference lib="webworker" />
/**
 * Transcrição offline com Whisper (OpenAI, MIT) via transformers.js + ONNX Runtime em
 * WebAssembly. O modelo vem embutido no app (public/runtimes/whisper): nada é baixado.
 */
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';

import { echoes } from './echo';

let asr: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

// ---------------------------------------------------------------- app instalado (Tauri)
// No app de computador o download do Hugging Face passa pela janela principal (cliente HTTP
// do sistema, sem as restrições da WebView) e os arquivos ficam guardados no IndexedDB,
// que funciona em todas as WebViews (o Cache do navegador nem sempre existe nelas).
const pending = new Map<number, { resolve(r: Response): void; reject(e: Error): void }>();
let seq = 0;
function proxyFetch(url: string, init?: RequestInit): Promise<Response> {
  const id = ++seq;
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
  postMessage({ type: 'fetch', id, url, headers });
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

const DB = 'gcp-calc-models';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('files');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const idbCache = {
  async match(key: string | Request): Promise<Response | undefined> {
    const k = typeof key === 'string' ? key : key.url;
    const db = await idb();
    const v = await new Promise<{ body: Blob; type: string } | undefined>((res, rej) => {
      const q = db.transaction('files').objectStore('files').get(k);
      q.onsuccess = () => res(q.result);
      q.onerror = () => rej(q.error);
    });
    // lê o conteúdo antes de fechar o banco (o Blob do IndexedDB pode ficar ilegível depois)
    const buf = v ? await v.body.arrayBuffer() : null;
    db.close();
    return v && buf ? new Response(buf, { status: 200, headers: { 'content-type': v.type, 'content-length': String(buf.byteLength) } }) : undefined;
  },
  async put(key: string | Request, res: Response): Promise<void> {
    const k = typeof key === 'string' ? key : key.url;
    const body = await res.blob();
    const db = await idb();
    await new Promise<void>((ok, rej) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put({ body, type: res.headers.get('content-type') || '' }, k);
      tx.oncomplete = () => ok();
      tx.onerror = () => rej(tx.error);
    });
    db.close();
  },
};

/**
 * Áudio curto com contexto (estilo do ditado e nomes da nota). O contexto entra como "texto
 * anterior", do jeito que o Whisper espera. Só no modelo preciso: no leve ele não ajudou nos testes.
 */
async function withPrompt(run: AutomaticSpeechRecognitionPipeline, audio: Float32Array, lang: string, prompt: string): Promise<string> {
  const p = run as unknown as {
    tokenizer: { encode(t: string, o: object): number[]; decode(ids: number[], o: object): string };
    processor(a: Float32Array): Promise<object>;
    model: { generate(o: object): Promise<{ tolist(): (number | bigint)[][] }> };
  };
  const enc = (t: string) => p.tokenizer.encode(t, { add_special_tokens: false });
  const ids = [...enc('<|startofprev|>'), ...enc(' ' + prompt).slice(-180), ...['<|startoftranscript|>', `<|${lang}|>`, '<|transcribe|>', '<|notimestamps|>'].flatMap(enc)];
  const out = await p.model.generate({ ...(await p.processor(audio)), decoder_input_ids: ids, max_new_tokens: 220 });
  return p.tokenizer.decode(out.tolist()[0].map(Number).slice(ids.length), { skip_special_tokens: true }).trim();
}

type FetchReply = { type: 'fetchResult'; id: number; ok: boolean; status: number; headers: Record<string, string>; body?: ArrayBuffer; error?: string };
self.onmessage = async (e: MessageEvent<{ audio?: Float32Array; prompt?: string; langCode?: string; lang: string; task: 'transcribe' | 'translate'; base: string; warm?: boolean; model?: string; remote?: boolean; proxy?: boolean; host?: string } | FetchReply>) => {
  if ('type' in e.data && e.data.type === 'fetchResult') {
    const r = e.data;
    const p = pending.get(r.id);
    pending.delete(r.id);
    if (!p) return;
    if (r.error) p.reject(new Error(r.error));
    else p.resolve(new Response(r.status === 204 || r.status === 304 ? null : (r.body ?? null), { status: r.status, headers: { ...r.headers, 'content-length': String(r.body?.byteLength ?? 0) } }));
    return;
  }
  const { audio, prompt, langCode, lang, task, base, warm, proxy } = e.data as Exclude<typeof e.data, FetchReply>;
  const model = (e.data as { model?: string }).model || 'onnx-community/whisper-base';
  try {
    if (!asr) {
      // modelo preciso: vem do Hugging Face na primeira vez e fica guardado no cache (offline depois)
      const remote = !!(e.data as { remote?: boolean }).remote;
      env.allowRemoteModels = remote;
      // o modelo baixado não existe entre os arquivos do app: nem procura lá (no app instalado a
      // WebView devolvia a página do app no lugar do arquivo → "JSON Parse error: <")
      env.allowLocalModels = !remote;
      const host = (e.data as { host?: string }).host;
      if (host) env.remoteHost = host;
      env.useCustomCache = !!proxy && remote;
      env.useBrowserCache = !env.useCustomCache && typeof caches !== 'undefined';
      if (env.useCustomCache) env.customCache = idbCache as never;
      // caminho relativo ao site (não URL completa): é o que a biblioteca trata como "modelo local"
      env.localModelPath = new URL(base).pathname + 'runtimes/whisper/';
      // arquivos opcionais que não existem: alguns servidores devolvem a página do app (HTML)
      // em vez de 404 — trata como "não encontrado"
      const realFetch = fetch;
      env.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String((input as Request).url ?? input);
        const res = proxy && /^https?:/.test(url) ? await proxyFetch(url, init) : await realFetch(input as never, init as never);
        if (res.ok && !url.endsWith('.html') && (res.headers.get('content-type') || '').includes('text/html')) {
          // página HTML no lugar de um arquivo do modelo (rede bloqueada, portal de login do Wi-Fi…)
          if (/^https?:/.test(url) && !url.startsWith(base)) throw new Error('o servidor respondeu com uma página em vez do arquivo do modelo — confira a internet e tente de novo');
          return new Response(null, { status: 404 });
        }
        return res;
      }) as typeof env.fetch;
      const wasm = env.backends.onnx.wasm!;
      wasm.wasmPaths = base + 'runtimes/ort/';
      wasm.numThreads = (self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
      postMessage({ type: 'status', s: 'loading' });
      asr = pipeline('automatic-speech-recognition', model, {
        dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
        device: 'wasm',
        progress_callback: (p: { status: string; progress?: number }) => {
          if (p.status === 'progress' && p.progress !== undefined) postMessage({ type: 'progress', p: Math.round(p.progress) });
        },
      }) as Promise<AutomaticSpeechRecognitionPipeline>;
    }
    const run = await asr;
    if (warm || !audio) {
      postMessage({ type: 'ready' });
      return;
    }
    postMessage({ type: 'status', s: 'working' });
    if (prompt && langCode && task === 'transcribe' && audio.length <= 29 * 16000) {
      const guess = await withPrompt(run, audio, langCode, prompt).catch(() => '');
      // repetiu o contexto ou entrou em laço: refaz sem ele
      if (guess && !echoes(guess, prompt) && !/(.{8,}?)\1{2,}/s.test(guess)) {
        postMessage({ type: 'done', text: guess });
        return;
      }
    }
    const out = (await run(audio, { language: lang, task, chunk_length_s: 30, stride_length_s: 5, no_repeat_ngram_size: 4 } as never)) as { text: string } | { text: string }[];
    const text = (Array.isArray(out) ? out.map((x) => x.text).join(' ') : out.text).trim();
    postMessage({ type: 'done', text });
  } catch (err) {
    asr = null;
    postMessage({ type: 'error', s: String((err as Error)?.message ?? err) });
  }
};
