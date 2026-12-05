/**
 * Arquivos enviados à IA: fotos (de contas, de expressões matemáticas…) vão como imagem para
 * modelos com visão; planilhas, PDFs e textos vão como texto, lidos no próprio aparelho.
 */
import type { ChatImage } from './providers';
import { compressImage } from '../lib/attachments';
import { readGrid } from '../lib/importer';

export interface AiFile {
  name: string;
  /** conteúdo de texto (planilhas, PDF, CSV, TXT, MD, JSON) */
  text?: string;
  /** imagem para a IA ler */
  image?: ChatImage;
  /** miniatura (data URL) para mostrar na tela e na nota */
  preview?: string;
}

export const AI_FILE_ACCEPT = 'image/*,.pdf,.xlsx,.xlsm,.xls,.csv,.tsv,.txt,.md,.markdown,.json';
const MAX_TEXT = 60_000;

export async function readForAi(file: File): Promise<AiFile> {
  if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic|bmp)$/i.test(file.name)) {
    const img = await compressImage(file);
    return { name: file.name, image: { mime: 'image/jpeg', data: img.src.split(',')[1] ?? '' }, preview: img.src };
  }
  let text: string;
  if (/\.json$/i.test(file.name)) text = await file.text();
  else {
    const grid = await readGrid(file);
    text = grid
      .map((r) => r.map((c) => c.trim()).filter(Boolean).join(' | '))
      .filter(Boolean)
      .join('\n');
  }
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT) + '\n[…]';
  return { name: file.name, text };
}

/** Abre o seletor de arquivos (ou a câmera). Precisa ser chamado num clique. */
export function pickAiFiles(opts: { camera?: boolean; imagesOnly?: boolean; multiple?: boolean } = {}): Promise<File[]> {
  return new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file';
    i.accept = opts.imagesOnly || opts.camera ? 'image/*' : AI_FILE_ACCEPT;
    if (opts.camera) i.setAttribute('capture', 'environment');
    i.multiple = !!opts.multiple && !opts.camera;
    i.style.display = 'none';
    i.onchange = () => {
      resolve(Array.from(i.files ?? []));
      i.remove();
    };
    if (!opts.camera) window.addEventListener('focus', () => setTimeout(() => !i.files?.length && resolve([]), 5000), { once: true });
    document.body.appendChild(i);
    i.click();
  });
}

/** Texto que acompanha os arquivos na mensagem para a IA. */
export function filesContext(files: AiFile[]): string {
  if (!files.length) return '';
  return (
    '\n\nAttached files:\n' +
    files.map((f) => (f.text !== undefined ? `=== ${f.name} ===\n${f.text || '(empty)'}` : `=== ${f.name} === (image attached)`)).join('\n\n')
  );
}

export const MATH_RULES = `Math in images or files (expressions, equations, functions):
- Transcribe each expression into calculator syntax: explicit "*" for multiplication (2*x, never 2x), "^" for powers, sqrt(x), cbrt(x), abs(x), sin/cos/tan in radians (degrees: sin(30 * pi / 180)), log(x) is base 10, ln(x), pi, e.
- First a heading "# <short title>", then a comment "// <the expression as written in the image>".
- A plain expression: one line "Resultado: <expression>" so the calculator computes it.
- An equation: solve it and show the work as lines the calculator evaluates, e.g. for a x² + b x + c = 0: "a = 1", "b = -5", "c = 6", "delta = b^2 - 4*a*c", "x1 = (-b + sqrt(delta)) / (2*a)", "x2 = (-b - sqrt(delta)) / (2*a)". Linear equations and systems: isolate step by step the same way. No real solution: say so in a "//" line.
- A function f(x) = …: define it on one line exactly as "f(x) = <expression>" and then evaluate useful points ("f(0)", "f(2)") and, when relevant, roots and vertex as above.
- Derivatives, integrals, limits: work them out yourself, write the symbolic result in a "//" line and add lines that evaluate it numerically.
- Several exercises in the same image: solve each one under its own heading line.
- If the image is unreadable, say what you could read in a "//" line.`;
