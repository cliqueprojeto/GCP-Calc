/** Primeiro uso: pede de uma vez as permissões (microfone e notificações) e guarda a escolha. */
import { useEffect, useState } from 'react';
import { Bell, Camera, Check, Mic, Settings2, ShieldCheck, X } from 'lucide-react';
import { Modal } from './ui';
import { useData } from '../store/data';
import { canOpenPermSettings, micState, nativeAllGranted, notifyState, openPermSettings, requestAll, requestMic, requestNotify, type PermKind, type PermState } from '../lib/permissions';
import { flushSave } from '../store/data';
import { useT } from '../i18n';
import { toast } from '../store/ui';

function StateTag({ s }: { s?: PermState }) {
  const t = useT();
  if (!s) return null;
  return <span className={`perm-state ps-${s}`}>{s === 'granted' ? <Check size={12} /> : s === 'denied' ? <X size={12} /> : null} {t(`perm.${s}`)}</span>;
}

export function PermissionsFirstRun() {
  const t = useT();
  const loaded = useData((s) => s.loaded);
  const perms = useData((s) => s.settings.permissions);
  const setSettings = useData((s) => s.setSettings);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    // Android com tudo já liberado (ex.: reinstalação): registra e não mostra a tela
    if (loaded && !perms?.asked && nativeAllGranted()) {
      setSettings({ permissions: { asked: true, mic: 'granted', notify: 'granted', at: Date.now() } });
      void flushSave();
      return;
    }
    if (loaded && !perms?.asked) {
      const id = setTimeout(() => setOpen(true), 1200);
      return () => clearTimeout(id);
    }
  }, [loaded, perms?.asked]);
  // grava na hora (se o sistema fechar o app durante o pedido, a escolha não se perde)
  const save = (p: { mic?: PermState; notify?: PermState }) => {
    setSettings({ permissions: { asked: true, ...p, at: Date.now() } });
    void flushSave();
  };
  return (
    <Modal open={open} onClose={() => (save({ mic: perms?.mic, notify: perms?.notify }), setOpen(false))} title={t('perm.title')} className="perm-modal">
      <div className="perm-hero">
        <ShieldCheck size={30} />
        <p>{t('perm.intro')}</p>
      </div>
      <div className="perm-list">
        <div className="perm-item">
          <Mic size={18} />
          <div>
            <b>{t('perm.mic')}</b>
            <small>{t('perm.micWhy')}</small>
          </div>
        </div>
        {!canOpenPermSettings && (
          <div className="perm-item">
            <Camera size={18} />
            <div>
              <b>{t('perm.camera')}</b>
              <small>{t('perm.cameraWhy')}</small>
            </div>
          </div>
        )}
        <div className="perm-item">
          <Bell size={18} />
          <div>
            <b>{t('perm.notify')}</b>
            <small>{t('perm.notifyWhy')}</small>
          </div>
        </div>
      </div>
      <p className="muted small">{t('perm.later')}</p>
      <div className="btn-row">
        <button className="btn" onClick={() => (save({}), setOpen(false))}>
          {t('perm.notNow')}
        </button>
        <span style={{ flex: 1 }} />
        <button
          className="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            save({});
            const r = await requestAll();
            save(r);
            setBusy(false);
            setOpen(false);
          }}
        >
          <ShieldCheck size={15} /> {t('perm.allowAll')}
        </button>
      </div>
    </Modal>
  );
}

/** Botão de cada permissão: pede, abre os Ajustes (se já foi negada) ou some quando está liberada. */
function PermButton({ kind, state, onAsk }: { kind: PermKind; state?: PermState; onAsk(): Promise<void> }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  if (!state || (canOpenPermSettings && state === 'unsupported')) return null;
  // no Mac o sistema pergunta uma vez só: depois disso, o caminho é a tela certa dos Ajustes
  if (canOpenPermSettings && state !== 'prompt')
    return (
      <button className={`btn small ${state === 'denied' ? 'primary' : ''}`} onClick={() => void openPermSettings(kind)}>
        <Settings2 size={13} /> {t('perm.openSettings')}
      </button>
    );
  return (
    <button
      className={`btn small ${state === 'prompt' ? 'primary' : ''}`}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await onAsk().finally(() => setBusy(false));
      }}
    >
      {t(state === 'prompt' ? 'perm.allow' : 'perm.ask')}
    </button>
  );
}

/** Seção das Configurações: situação de cada permissão, atualizada sozinha enquanto a tela está aberta. */
export function PermissionsSettings() {
  const t = useT();
  const setSettings = useData((s) => s.setSettings);
  const perms = useData((s) => s.settings.permissions);
  const [mic, setMic] = useState<PermState>();
  const [notify, setNotify] = useState<PermState>();
  useEffect(() => {
    const read = () => {
      void micState().then(setMic);
      void notifyState().then(setNotify);
    };
    read();
    // quem volta dos Ajustes do Sistema vê a mudança na hora
    window.addEventListener('focus', read);
    const id = canOpenPermSettings ? setInterval(read, 1500) : undefined;
    return () => {
      window.removeEventListener('focus', read);
      clearInterval(id);
    };
  }, []);
  const update = (p: { mic?: PermState; notify?: PermState }) => setSettings({ permissions: { asked: true, ...perms, ...p, at: Date.now() } });
  return (
    <div className="perm-settings">
      <div className="perm-row">
        <Mic size={17} />
        <div>
          <b>{t('perm.mic')}</b>
          <small>{t('perm.micWhy')}</small>
        </div>
        <StateTag s={mic} />
        <PermButton kind="mic" state={mic} onAsk={async () => { const s = await requestMic(); setMic(s); update({ mic: s }); }} />
      </div>
      {(window as unknown as { GcpNative?: { permission?(n: string): string } }).GcpNative?.permission && (
        <div className="perm-row">
          <Camera size={17} />
          <div>
            <b>{t('perm.camera')}</b>
            <small>{t('perm.cameraWhy')}</small>
          </div>
          <StateTag s={(window as unknown as { GcpNative: { permission(n: string): string } }).GcpNative.permission('camera') === 'granted' ? 'granted' : 'prompt'} />
          <button className="btn small" onClick={() => (window as unknown as { GcpNative: { requestPermissions(): void } }).GcpNative.requestPermissions()}>
            {t('perm.ask')}
          </button>
        </div>
      )}
      <div className="perm-row">
        <Bell size={17} />
        <div>
          <b>{t('perm.notify')}</b>
          <small>{t('perm.notifyWhy')}</small>
        </div>
        <StateTag s={notify} />
        <PermButton kind="notify" state={notify} onAsk={async () => { const s = await requestNotify(); setNotify(s); update({ notify: s }); if (canOpenPermSettings && s === 'prompt') toast(t('perm.moveToApps'), 'error'); }} />
      </div>
      <p className="muted small">{t(canOpenPermSettings ? 'perm.macHelp' : 'perm.deniedHelp')}</p>
    </div>
  );
}
