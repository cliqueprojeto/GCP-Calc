import { afterEach, describe, expect, it, vi } from 'vitest';
import { itemNames, resampleTo16k, toWav, transcribe, voicePrompt } from '../src/lib/voice';
import type { AiProvider } from '../src/lib/types';

const tone = (hz: number, rate: number) => Float32Array.from({ length: rate }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
const rms = (x: Float32Array) => Math.sqrt(x.slice(200, -200).reduce((s, v) => s + v * v, 0) / (x.length - 400));

describe('transcrição', () => {
  it.each([44100, 48000])('reamostra de %i Hz mantendo a voz e tirando os agudos que virariam chiado', (rate) => {
    const voice = resampleTo16k([tone(1000, rate)], rate);
    expect(voice.length).toBe(16000);
    expect(rms(voice)).toBeCloseTo(Math.SQRT1_2, 2);
    expect(rms(resampleTo16k([tone(11000, rate)], rate))).toBeLessThan(0.01);
  });

  it('leva os nomes da nota para o contexto', () => {
    const p = voicePrompt('pt', [...itemNames('Cachê da Zélia: R$ 800\n#Despesas\nsom = 200'), 'Produção_Executiva']);
    expect(p).toContain('Cachê da Zélia');
    expect(p).toContain('Produção Executiva');
    expect(voicePrompt('pt', Array.from({ length: 500 }, (_, i) => `Fornecedor ${i}`)).length).toBeLessThan(500);
  });

  afterEach(() => vi.unstubAllGlobals());
  it('manda WAV com o contexto e tenta o modelo seguinte se o primeiro falhar', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      bodies.push(new TextDecoder('latin1').decode(init.body as Uint8Array));
      return bodies.length === 1 ? new Response('{"error":{"message":"x"}}', { status: 404 }) : new Response('{"text":" ok "}');
    });
    const groq = { id: 'g', kind: 'groq', name: 'Groq', apiKey: 'k', model: '', baseUrl: 'https://x.test' } as unknown as AiProvider;
    expect(await transcribe([groq], toWav(tone(440, 16000)), 'pt', 'NOMES')).toBe('ok');
    expect(bodies[0]).toContain('whisper-large-v3\r\n');
    expect(bodies[1]).toContain('whisper-large-v3-turbo');
    expect(bodies[1]).toContain('nota.wav');
    expect(bodies[1]).toContain('NOMES');
    expect(bodies[1]).toContain('RIFF');
  });

  it('não aceita o próprio contexto como transcrição (áudio sem fala)', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ text: 'aluguel R$ 1.200, luz R$ 95,40' })));
    const groq = { id: 'g', kind: 'groq', name: 'Groq', apiKey: 'k', model: '', baseUrl: 'https://x.test' } as unknown as AiProvider;
    await expect(transcribe([groq], toWav(tone(440, 16000)), 'pt')).rejects.toThrow('empty');
  });
});
