/**
 * Inserção inteligente: itens novos (ditado, IA) vão para a seção que já existe no bloco —
 * despesas na última linha de #Despesas, receitas na de #Receitas —, antes do "total" e sem
 * criar seção repetida. O que não tiver seção correspondente vai para o fim.
 */
import type { LineResult } from '../engine/evaluate';
import { classifyTerm, type Kind } from '../engine/vocab';

export interface Incoming {
  line: string;
  tone?: Kind;
  /** fórmula pedida (total, saldo, média…): vai para o fim do bloco */
  formula?: boolean;
}

interface Sec {
  tone: Kind;
  name: string;
  /** índice da linha depois da qual entram os itens novos */
  after: number;
}

const AGG_LINE = /^\s*(total|subtotal|soma|saldo|sobra|resultado|balance|left|sum|average|média|media|promedio)\b/i;

/** linha comparável: sem emojis, maiúsculas, espaços extras, separador de milhar e ",00" */
export function normLine(l: string): string {
  return l
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D\u20E3\p{Emoji_Modifier}]/gu, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1')
    .replace(/[.,]00(?!\d)/g, '')
    .replace(/\s*([:=*+\-|])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** nomes das seções a criar quando o bloco ainda não tem a do tipo (usa os que a nota já usa) */
const foldName = (s: string) =>
  s
    .replace(/^#+\s*/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
/** nomes genéricos de receitas/despesas: casam pelo tipo com a seção do bloco (#Despesas ↔ #Gastos) */
const GENERIC = /^(receitas?|despesas?|gastos?|ganhos?|entradas?|saidas?|rendas?|custos?|income|incomes|expenses?|revenue|costs?|ingresos?|egresos?|gastos?)$/;

export interface SectionNames {
  income: string;
  expense: string;
}

export function insertIntoSections(
  text: string,
  results: LineResult[],
  incoming: Incoming[],
  names: SectionNames = { income: 'Receitas', expense: 'Despesas' },
): { text: string; placed: { name: string; n: number }[]; skipped: number } {
  const lines = text.split('\n');
  // o que já está no bloco não entra de novo (a IA às vezes devolve a nota inteira)
  const existing = new Set(lines.map(normLine).filter(Boolean));
  let skipped = 0;
  incoming = incoming.filter((it) => {
    const k = normLine(it.line);
    if (!k || /^#/.test(k) || it.formula && !existing.has(k)) return true;
    if (existing.has(k)) {
      if (!AGG_LINE.test(it.line) && !k.includes('#')) skipped++;
      return false;
    }
    existing.add(k);
    return true;
  });
  const secs: Sec[] = [];
  /** todas as seções do bloco pelo nome (também as sem tipo: #Transporte, #Equipe…) */
  const byName = new Map<string, Sec>();
  let cur: Sec | null = null;
  lines.forEach((l, i) => {
    const r = results[i];
    if (r?.kind === 'header') {
      cur = r.section ? { tone: r.tone as Kind, name: r.section, after: i } : null;
      if (cur) {
        byName.set(foldName(r.section!), cur);
        if (r.tone) secs.push(cur);
      }
      return;
    }
    if (!cur) return;
    // item da seção (com valor, sem ser total/saldo)
    if ((r?.kind === 'value' && !r.aggregate) || (r?.kind === 'error' && !AGG_LINE.test(l))) cur.after = i;
  });
  const has = (k: Kind) => secs.find((s) => s.tone === k);

  // limpa o que veio: títulos e totais que já existem no bloco saem; itens herdam o tipo do título
  const items: (Incoming & { into?: Sec | string })[] = [];
  let headerTone: Kind | undefined;
  /** seção nomeada que está recebendo os próximos itens (ditada ou vinda da IA) */
  let into: Sec | string | undefined;
  const explicit = new Map<string, string[]>();
  const incomingHeads = new Set<Kind>();
  for (const it of incoming) {
    const l = it.line;
    if (!l.trim()) continue;
    if (it.formula) {
      items.push({ line: l, formula: true });
      continue;
    }
    const head = l.match(/^\s*#+\s*([^\n]*)$/);
    if (head && !GENERIC.test(foldName(head[1]))) {
      // seção com nome próprio ("#Transporte", "#Equipe"): a que já existe recebe; senão, cria
      const name = head[1].trim();
      const sec = byName.get(foldName(name));
      into = sec ?? name.replace(/\s+/g, '');
      if (!sec && !explicit.has(into as string)) explicit.set(into as string, []);
      headerTone = undefined;
      continue;
    }
    if (head) {
      into = undefined;
      headerTone = classifyTerm(head[1]);
      if (headerTone) incomingHeads.add(headerTone);
      if (headerTone && has(headerTone)) continue;
      items.push({ line: l });
      continue;
    }
    // totais que vêm junto com um título repetido (a IA refez a seção) saem; fórmulas soltas ficam
    if (secs.length && headerTone && has(headerTone) && AGG_LINE.test(l)) continue;
    if (into && !AGG_LINE.test(l)) {
      items.push({ line: l, into });
      continue;
    }
    items.push({ line: l, tone: it.tone ?? headerTone ?? classifyTerm(l) });
  }

  const bySec = new Map<Sec, string[]>();
  const rest: string[] = [];
  // receitas/despesas sem seção no bloco: cria a seção (com os nomes que a nota já usa) e o total
  const created = new Map<Kind, string[]>();
  for (const it of items) {
    if (it.into) {
      if (typeof it.into === 'string') explicit.get(it.into)!.push(it.line);
      else bySec.set(it.into, [...(bySec.get(it.into) ?? []), it.line]);
      continue;
    }
    const s = it.tone && !it.formula ? has(it.tone) : undefined;
    if (s) bySec.set(s, [...(bySec.get(s) ?? []), it.line]);
    else if (it.tone && !it.formula && !incomingHeads.has(it.tone) && !/^\s*#/.test(it.line)) created.set(it.tone, [...(created.get(it.tone) ?? []), it.line]);
    else rest.push(it.line);
  }
  const newSecs: string[] = [];
  for (const k of ['income', 'expense'] as Kind[]) {
    const add = created.get(k);
    if (!add?.length) continue;
    const name = (k === 'income' ? names.income : names.expense).replace(/\s+/g, '');
    if (newSecs.length || text.trim()) newSecs.push('');
    newSecs.push(`#${name}`, ...add, `Total #${name}`);
  }
  // insere de baixo para cima para os índices continuarem valendo
  const order = [...bySec.entries()].sort((a, b) => b[0].after - a[0].after);
  for (const [s, add] of order) lines.splice(s.after + 1, 0, ...add);
  let out = lines.join('\n');
  for (const [name, add] of explicit) {
    if (newSecs.length || out.trim()) newSecs.push('');
    newSecs.push(`#${name}`, ...add, ...(add.length ? [`Total #${name}`] : []));
  }
  if (newSecs.length) out = out.replace(/\s+$/, '') + (out.trim() ? '\n' : '') + newSecs.join('\n');
  if (rest.length) out = out.replace(/\s+$/, '') + (out.trim() ? '\n' : '') + rest.join('\n');
  return {
    text: out,
    placed: [
      ...[...bySec.entries()].map(([s, a]) => ({ name: s.name, n: a.length })),
      ...[...created.entries()].map(([k, a]) => ({ name: k === 'income' ? names.income : names.expense, n: a.length })),
      ...[...explicit.entries()].map(([name, a]) => ({ name, n: a.length })),
    ],
    skipped,
  };
}
