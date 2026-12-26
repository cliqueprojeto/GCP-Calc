import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Google Drive de mentira: só o que o app usa (listar, baixar, enviar, atualizar e apagar). */
const drive = new Map<string, { name: string; body: string; modified: number }>();
let clock = 1;
vi.mock('../src/lib/platform', async (orig) => ({
  ...(await orig<typeof import('../src/lib/platform')>()),
  netFetch: async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const id = u.pathname.split('/files/')[1];
    const json = (o: unknown) => new Response(JSON.stringify(o));
    const stamp = (key: string) => ({ id: key, modifiedTime: new Date(drive.get(key)!.modified).toISOString() });
    if (init.method === 'DELETE') return drive.delete(id), new Response(null, { status: 204 });
    if (init.method === 'PATCH') {
      drive.set(id, { ...drive.get(id)!, body: String(init.body), modified: ++clock * 1000 });
      return json(stamp(id));
    }
    if (init.method === 'POST') {
      const [, meta, content] = String(init.body).split(/--gcpcalc\w+/).map((p) => p.split('\r\n\r\n')[1]?.trim());
      const key = `f${++clock}`;
      drive.set(key, { name: JSON.parse(meta).name, body: content, modified: clock * 1000 });
      return json(stamp(key));
    }
    if (id) return new Response(drive.get(id)!.body);
    const files = [...drive].map(([k, f]) => ({ ...stamp(k), name: f.name, size: String(f.body.length) }));
    return json({ files: files.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime)) });
  },
}));

const { useData } = await import('../src/store/data');
const { backupNow, listBackups, restoreBackup, syncNow } = await import('../src/cloud/cloud');

const S = () => useData.getState();
const active = () => S().notes.filter((n) => !n.deleted).map((n) => n.title).sort();
const wait = () => new Promise((r) => setTimeout(r, 5));
const backupId = async () => (await listBackups()).filter((f) => f.name.startsWith('GCP-Calc-backup-')).pop()!.id;
const connect = (passphrase = 'frase-secreta') =>
  S().setSettings((s) => ({ cloud: { ...s.cloud, passphrase, keep: 3, accounts: [{ provider: 'gdrive', accessToken: 'x', expiresAt: Date.now() + 1e9, connectedAt: 0 }] } }));
const emptyDevice = () => useData.setState({ notes: [], folders: [], tags: [], templates: [], reminders: [], inbox: [], shares: [] });

describe('restauração completa da nuvem', () => {
  beforeEach(() => {
    drive.clear();
    emptyDevice();
    connect();
  });

  it('volta exatamente ao backup e a sincronização seguinte não desfaz', async () => {
    const a = S().createNote({ title: 'Orçamento' });
    const b = S().createNote({ title: 'Viagem' });
    const folder = S().createFolder('Casa');
    await syncNow();
    await backupNow();
    const id = await backupId();
    await wait();
    S().updateNote(a, (n) => void (n.title = 'Orçamento estragado'));
    S().trashNote(b);
    S().deleteFolder(folder);
    S().createNote({ title: 'Criada depois' });
    await syncNow();
    await wait();

    await restoreBackup(id);
    expect(active()).toEqual(['Orçamento', 'Viagem']);
    expect(S().folders.filter((f) => !f.deleted).map((f) => f.name)).toEqual(['Casa']);
    await syncNow();
    expect(active()).toEqual(['Orçamento', 'Viagem']);
    // o que não estava no backup vai para a lixeira, não some
    expect(S().notes.find((n) => n.title === 'Criada depois')?.deleted).toBeTruthy();

    // outro aparelho, com a versão estragada, recebe a restauração
    emptyDevice();
    await syncNow();
    expect(active()).toEqual(['Orçamento', 'Viagem']);
  });

  it('num aparelho novo, restaura mesmo com dados mais novos na sincronização', async () => {
    const a = S().createNote({ title: 'Antiga' });
    await backupNow();
    const id = await backupId();
    await wait();
    S().updateNote(a, (n) => void (n.title = 'Nova'));
    S().createNote({ title: 'Outra' });
    await syncNow();
    emptyDevice();
    await wait();
    await restoreBackup(id);
    await syncNow();
    expect(active()).toEqual(['Antiga']);
  });

  it('guarda o estado atual antes de restaurar, sem apagar backups antigos', async () => {
    const a = S().createNote({ title: 'v1' });
    for (let i = 0; i < 3; i++) await backupNow();
    const id = await backupId();
    await wait();
    S().updateNote(a, (n) => void (n.title = 'v2'));
    await restoreBackup(id);
    expect(active()).toEqual(['v1']);
    expect(drive.has(id)).toBe(true);
    const newest = (await listBackups()).find((f) => f.name.startsWith('GCP-Calc-backup-'))!;
    await wait();
    await restoreBackup(newest.id);
    expect(active()).toEqual(['v2']);
  });

  it('com a frase-senha errada não mexe em nada; com a antiga, restaura', async () => {
    S().createNote({ title: 'Do backup' });
    await backupNow();
    const id = await backupId();
    emptyDevice();
    connect('outra-frase');
    S().createNote({ title: 'Atual' });
    await expect(restoreBackup(id)).rejects.toThrow('wrong-passphrase');
    expect(active()).toEqual(['Atual']);
    await restoreBackup(id, 'frase-secreta');
    expect(active()).toEqual(['Do backup']);
  });
});
