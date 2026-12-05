import { describe, expect, it, vi } from 'vitest';
import { canRedo, canUndo, redoNote, undoNote, useData } from '../src/store/data';

describe('desfazer / refazer', () => {
  it('desfaz e refaz edições de uma nota, agrupando digitação rápida', () => {
    vi.useFakeTimers();
    const st = useData.getState();
    const id = st.createNote({ title: 'T' });
    const bid = useData.getState().notes.find((n) => n.id === id)!.blocks[0].id;
    const text = () => (useData.getState().notes.find((n) => n.id === id)!.blocks[0] as { text: string }).text;
    useData.getState().updateBlock(id, bid, { text: '1' });
    useData.getState().updateBlock(id, bid, { text: '12' }); // mesma rajada
    vi.advanceTimersByTime(1500);
    useData.getState().updateBlock(id, bid, { text: '12 + 3' });
    expect(canUndo(id)).toBe(true);
    undoNote(id);
    expect(text()).toBe('12');
    undoNote(id);
    expect(text()).toBe('');
    expect(canUndo(id)).toBe(false);
    redoNote(id);
    redoNote(id);
    expect(text()).toBe('12 + 3');
    expect(canRedo(id)).toBe(false);
    undoNote(id);
    useData.getState().updateBlock(id, bid, { text: 'novo' });
    expect(canRedo(id)).toBe(false);
    vi.useRealTimers();
  });
});

import { rankModels } from '../src/ai/providers';
describe('ordem dos modelos', () => {
  it('Gemini: versão mais nova e Flash antes de Pro', () => {
    const r = rankModels('gemini', ['gemini-2.5-pro', 'gemini-3.5-pro', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'text-embedding-004', 'gemini-2.5-flash-native-audio', 'gemini-live-2.5-flash']);
    expect(r[0]).toBe('gemini-3.5-flash');
    expect(r[1]).toBe('gemini-3.5-pro');
    expect(r).not.toContain('text-embedding-004');
    expect(r).not.toContain('gemini-live-2.5-flash');
  });
});
