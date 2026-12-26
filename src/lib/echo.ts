const plain = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** a "transcrição" é só o contexto devolvido? (acontece com áudio sem fala) */
export const echoes = (text: string, prompt: string) => plain(text).length > 12 && plain(prompt).includes(plain(text));
