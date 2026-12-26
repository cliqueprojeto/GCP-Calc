/**
 * Anotações por voz: gravação (MediaRecorder), ditado ao vivo quando a WebView oferece
 * reconhecimento de fala, transcrição pela IA configurada (OpenAI, Groq, Mistral ou Gemini)
 * e conversão do que foi dito em linhas de cálculo.
 */
import { ensureMic } from './permissions';
import type { AiProvider, Lang } from './types';
import { base, json } from '../ai/providers';
import { netFetch } from './platform';

export const MAX_RECORD_MS = 5 * 60_000;

const SPEECH_LANG: Record<Lang, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-ES' };

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/aac']) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return '';
}

export const canRecord = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

type SR = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onend: (() => void) | null;
};
const SpeechCtor = (): (new () => SR) | undefined => {
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};
export const canLiveDictate = () => typeof window !== 'undefined' && !!SpeechCtor();

export interface Recording {
  blob: Blob;
  mime: string;
  ms: number;
  /** texto do ditado ao vivo (quando houve) */
  live: string;
  /** áudio cru do microfone já em 16 kHz mono (para o Whisper offline) */
  pcm16k?: Float32Array;
}

/**
 * Reamostragem para 16 kHz com filtro passa-baixas (sinc com janela de Blackman). Sem o filtro, os
 * agudos acima de 8 kHz ("s", "f", "ch") dobram para dentro da faixa da voz e viram chiado.
 */
export function resampleTo16k(chunks: Float32Array[], rate: number): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Float32Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  if (rate === 16000) return all;
  const ratio = rate / 16000;
  const cut = Math.min(1, 1 / ratio) * 0.94;
  const half = Math.ceil(16 * Math.max(1, ratio));
  // filtro pré-calculado em frações de amostra (44,1 kHz cai entre amostras)
  const PH = 32;
  const taps = 2 * half + 1;
  const table = new Float32Array(PH * taps);
  for (let p = 0; p < PH; p++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const n = k - half - p / PH;
      const w = Math.abs(n) > half ? 0 : 0.42 + 0.5 * Math.cos((Math.PI * n) / half) + 0.08 * Math.cos((2 * Math.PI * n) / half);
      sum += table[p * taps + k] = (n ? Math.sin(Math.PI * cut * n) / (Math.PI * n) : cut) * w;
    }
    for (let k = 0; k < taps; k++) table[p * taps + k] /= sum;
  }
  const out = new Float32Array(Math.floor(total / ratio));
  for (let i = 0; i < out.length; i++) {
    const q = Math.round(i * ratio * PH);
    const a = Math.floor(q / PH);
    const row = (q % PH) * taps;
    let v = 0;
    for (let k = Math.max(0, half - a); k < taps && a + k - half < total; k++) v += all[a + k - half] * table[row + k];
    out[i] = v;
  }
  return out;
}

/** PCM 16 kHz mono → WAV 16 bits (sem perda, e aceito por todos os provedores de transcrição) */
export function toWav(pcm: Float32Array, rate = 16000): Blob {
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o: number, x: string) => [...x].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + pcm.length * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return new Blob([v.buffer], { type: 'audio/wav' });
}

/**
 * Contexto para a transcrição: o estilo do ditado (itens e valores) e os nomes que já existem na
 * nota, para "coordenação" ou o nome de um fornecedor saírem escritos do mesmo jeito.
 */
export function voicePrompt(lang: Lang, names: string[]): string {
  const style = {
    pt: 'Orçamento em reais: aluguel R$ 1.200, luz R$ 95,40, cachê R$ 800. Hashtag Despesas, categoria Receitas, previsto e realizado.',
    en: 'Budget: rent $1,200, electricity $95.40, fee $800. Hashtag Expenses, category Income, planned and actual.',
    es: 'Presupuesto: alquiler 1.200, luz 95,40, honorarios 800. Hashtag Gastos, categoría Ingresos, previsto y realizado.',
  }[lang];
  let list = '';
  for (const n of new Set(names.map((x) => x.replace(/[#_\s]+/g, ' ').trim()).filter((x) => x.length > 2 && x.length < 40 && /\p{L}/u.test(x)))) {
    if (list.length + n.length > 300) break;
    list += (list ? ', ' : '') + n;
  }
  // os nomes por último: é a parte do contexto que mais pesa no Whisper
  return list ? `${style} ${list}.` : style;
}

/** nomes dos itens escritos na nota ("Aluguel: R$ 1.200" → "Aluguel") */
export const itemNames = (text: string) => [...text.matchAll(/^\s*(?:[-*•]\s*)?([^:=\n\d#/][^:=\n]{1,38}?)\s*[:=]/gm)].map((m) => m[1]);

/** Gravador com medidor de nível e ditado ao vivo opcional. */
export class Recorder {
  private stream?: MediaStream;
  private rec?: MediaRecorder;
  private chunks: Blob[] = [];
  private started = 0;
  private ctx?: AudioContext;
  private raf = 0;
  private sr?: SR;
  private finalText = '';
  private interim = '';
  private stopping = false;
  private pcm: Float32Array[] = [];
  private rate = 48000;

  constructor(
    private lang: Lang,
    private onLevel: (v: number) => void,
    private onLive: (text: string) => void,
  ) {}

  async start() {
    if (!(await ensureMic())) throw new Error('mic-denied');
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const mime = pickMime();
    this.rec = new MediaRecorder(this.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined);
    this.chunks = [];
    this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.rec.start(500);
    this.started = Date.now();
    // medidor de nível
    try {
      this.ctx = new AudioContext();
      const an = this.ctx.createAnalyser();
      an.fftSize = 512;
      const srcNode = this.ctx.createMediaStreamSource(this.stream);
      srcNode.connect(an);
      // cópia crua do áudio para a transcrição offline
      this.rate = this.ctx.sampleRate;
      try {
        const sp = this.ctx.createScriptProcessor(4096, 1, 1);
        const mute = this.ctx.createGain();
        mute.gain.value = 0;
        sp.onaudioprocess = (e) => {
          if (!this.stopping) this.pcm.push(new Float32Array(e.inputBuffer.getChannelData(0)));
        };
        srcNode.connect(sp);
        sp.connect(mute);
        mute.connect(this.ctx.destination);
      } catch {
        /* sem captura crua: usa o arquivo gravado */
      }
      const buf = new Uint8Array(an.fftSize);
      const loop = () => {
        an.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += ((v - 128) / 128) ** 2;
        this.onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 3));
        this.raf = requestAnimationFrame(loop);
      };
      loop();
    } catch {
      /* sem medidor */
    }
    // ditado ao vivo (Chrome/Android no navegador); no app instalado normalmente não existe
    const Ctor = SpeechCtor();
    if (Ctor) {
      try {
        const sr = new Ctor();
        sr.lang = SPEECH_LANG[this.lang];
        sr.continuous = true;
        sr.interimResults = true;
        sr.onresult = (e) => {
          let interim = '';
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i];
            if (r.isFinal) this.finalText += r[0].transcript + ' ';
            else interim += r[0].transcript;
          }
          this.interim = interim;
          this.onLive((this.finalText + interim).trim());
        };
        sr.onerror = () => undefined;
        sr.onend = () => {
          // o reconhecimento para sozinho em pausas longas: retoma enquanto grava
          if (!this.stopping) {
            try {
              sr.start();
            } catch {
              /* já parado */
            }
          }
        };
        sr.start();
        this.sr = sr;
      } catch {
        this.sr = undefined;
      }
    }
  }

  get elapsed() {
    return this.started ? Date.now() - this.started : 0;
  }

  async stop(): Promise<Recording> {
    this.stopping = true;
    cancelAnimationFrame(this.raf);
    try {
      this.sr?.stop();
    } catch {
      /* ok */
    }
    const ms = this.elapsed;
    const rec = this.rec;
    const done = new Promise<void>((r) => {
      if (!rec || rec.state === 'inactive') return r();
      rec.onstop = () => r();
    });
    rec?.state !== 'inactive' && rec?.stop();
    await done;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => undefined);
    const mime = rec?.mimeType || 'audio/webm';
    const pcm16k = this.pcm.length ? resampleTo16k(this.pcm, this.rate) : undefined;
    return { blob: new Blob(this.chunks, { type: mime }), mime, ms, live: (this.finalText + this.interim).trim(), pcm16k };
  }

  cancel() {
    void this.stop();
  }
}

// ------------------------------------------------------------------ transcrição

/** Provedores que transcrevem áudio (nessa ordem de preferência). */
const AUDIO_KINDS = ['groq', 'openai', 'gemini', 'mistral'] as const;
export const audioProviders = (ps: AiProvider[]) =>
  [...ps].filter((p) => (AUDIO_KINDS as readonly string[]).includes(p.kind) && (p.apiKey || p.kind === 'custom')).sort((a, b) => AUDIO_KINDS.indexOf(a.kind as never) - AUDIO_KINDS.indexOf(b.kind as never));

const TRANSCRIBE_MODEL: Record<string, string[]> = {
  openai: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
  groq: ['whisper-large-v3', 'whisper-large-v3-turbo'],
  mistral: ['voxtral-mini-latest'],
};

const extFor = (mime: string) => (mime.includes('wav') ? 'wav' : mime.includes('mp4') || mime.includes('aac') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm');

function multipart(fields: Record<string, string>, file: { name: string; type: string; data: Uint8Array }) {
  const boundary = '----gcpcalc' + Math.random().toString(16).slice(2);
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(file.data);
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const body = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    body.set(p, o);
    o += p.length;
  }
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

const toB64 = (u8: Uint8Array) => {
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(bin);
};

async function transcribeWith(p: AiProvider, audio: Uint8Array, mime: string, lang: Lang, prompt: string): Promise<string> {
  const cleanMime = mime.split(';')[0];
  if (p.kind === 'gemini') {
    const model = p.model && /gemini/.test(p.model) ? p.model : 'gemini-2.5-flash';
    const data = await json(
      await netFetch(`${base(p)}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(p.apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          generationConfig: { temperature: 0 },
          contents: [
            {
              role: 'user',
              parts: [
                { text: `Transcribe this audio verbatim in ${SPEECH_LANG[lang]}. Keep numbers as digits and currency as spoken. If there is no speech, reply with nothing. Spelling reference for names and amounts (do not copy it into the answer): "${prompt}". Reply with the transcript only.` },
                { inline_data: { mime_type: cleanMime, data: toB64(audio) } },
              ],
            },
          ],
        }),
      }),
    );
    return (data.candidates?.[0]?.content?.parts || []).map((x: { text?: string }) => x.text || '').join('').trim();
  }
  let lastErr: unknown;
  for (const model of TRANSCRIBE_MODEL[p.kind] ?? ['whisper-1']) {
    try {
      const mp = multipart({ model, language: lang, response_format: 'json', temperature: '0', ...(p.kind !== 'mistral' && { prompt }) }, { name: `nota.${extFor(cleanMime)}`, type: cleanMime, data: audio });
      const headers: Record<string, string> = { 'Content-Type': mp.type };
      if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
      const data = await json(await netFetch(`${base(p)}/audio/transcriptions`, { method: 'POST', headers, body: mp.body }));
      return String(data.text ?? '').trim();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

const plain = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const echoes = (text: string, prompt: string) => plain(text).length > 12 && plain(prompt).includes(plain(text));

/** Transcreve com o primeiro provedor que funcionar. */
export async function transcribe(providers: AiProvider[], blob: Blob, lang: Lang, prompt = voicePrompt(lang, [])): Promise<string> {
  const list = audioProviders(providers);
  if (!list.length) throw new Error('no-audio-provider');
  const audio = new Uint8Array(await blob.arrayBuffer());
  let lastErr: unknown;
  for (const p of list) {
    try {
      const text = await transcribeWith(p, audio, blob.type || 'audio/webm', lang, prompt);
      // áudio sem fala: o Whisper às vezes devolve o próprio contexto, com valores que ninguém disse
      if (text && !echoes(text, prompt)) return text;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('empty');
}

export const blobToDataUrl = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });

export async function dataUrlToBlob(url: string): Promise<Blob> {
  const [head, data] = url.split(',');
  const mime = head.match(/data:([^;]+)/)?.[1] ?? 'audio/webm';
  const bin = atob(data);
  return new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: mime });
}
