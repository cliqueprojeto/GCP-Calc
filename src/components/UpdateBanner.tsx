/** Atualizações: verificação, aviso (no app e no sistema) e instalação com um clique. */
import { create } from 'zustand';
import { Download, X } from 'lucide-react';
import { canAutoInstall, checkForUpdate, downloadAndInstall, isCheckDue, type ReleaseInfo } from '../lib/updater';
import { isMobile, isTauri, openUrl } from '../lib/platform';
import { systemNotify } from '../lib/notify';
import { resolveLang, translate, useT } from '../i18n';
import { useData } from '../store/data';
import { toast, useUi } from '../store/ui';

interface UpdState {
  release: ReleaseInfo | null;
  checking: boolean;
  last?: 'latest' | 'error' | 'available';
  error?: string;
  /** 0 a 1 durante o download */
  progress: number | null;
  /** versão que a pessoa deixou para depois nesta sessão */
  later?: string;
}

export const useUpdateStore = create<UpdState>(() => ({ release: null, checking: false, progress: null }));

export const useUpdate = () => useUpdateStore((s) => s.release);

const tr = (k: Parameters<typeof translate>[1], v?: Record<string, string>) => translate(resolveLang(useData.getState().settings.lang), k, v);

let notified = '';

export async function runUpdateCheck(force = false, minGap = 0) {
  if (useUpdateStore.getState().progress !== null || (!force && !isCheckDue(minGap))) return;
  useUpdateStore.setState({ checking: true });
  const r = await checkForUpdate();
  useUpdateStore.setState({
    checking: false,
    last: r.status,
    release: r.status === 'available' ? r.release : null,
    error: r.status === 'error' ? r.error : undefined,
  });
  // aviso do sistema, uma vez por versão
  if (r.status === 'available' && isTauri && !force && notified !== r.release.version) {
    notified = r.release.version;
    await systemNotify(tr('update.available', { v: r.release.version }), tr('upd.notifBody'), `update-${r.release.version}`);
  }
}

/** Ao abrir e, com o app aberto, de tempos em tempos (respeita a frequência escolhida). */
export function startUpdateChecks() {
  setTimeout(() => runUpdateCheck(), 4_000);
  setInterval(() => runUpdateCheck(false, 6 * 3600_000), 30 * 60_000);
}

export async function installUpdate() {
  const { release, progress } = useUpdateStore.getState();
  if (!release || progress !== null) return;
  if (!release.asset) return openUrl(release.url);
  useUpdateStore.setState({ progress: 0 });
  try {
    const r = await downloadAndInstall(release, (n, total) => useUpdateStore.setState({ progress: total ? n / total : 0 }));
    if (r === 'permission') toast(tr('upd.allowInstall'));
    else if (r === 'installing') toast(tr('upd.installing'), 'ok');
  } catch (e) {
    const m = String((e as Error)?.message || e);
    toast(m === 'manual-dmg' ? tr('upd.manualDmg') : m, 'error');
  } finally {
    useUpdateStore.setState({ progress: null });
  }
}

export function UpdateBanner() {
  const t = useT();
  const { release, progress, later } = useUpdateStore();
  const go = useUi((s) => s.go);
  if (!isTauri || !release || later === release.version) return null;
  return (
    <div className={`upd-banner ${isMobile ? 'mobile' : ''}`} role="status">
      <Download size={18} />
      <div>
        <b>{t('update.available', { v: release.version })}</b>
        {progress === null ? (
          <button className="link" onClick={() => go({ kind: 'settings', section: 'updates' })}>
            {t('upd.whatsNew')}
          </button>
        ) : (
          <div className="prog-track">
            <div className="prog-fill" style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </div>
      <button className="btn sm primary grad" disabled={progress !== null} onClick={() => void installUpdate()}>
        {progress !== null ? `${Math.round(progress * 100)}%` : canAutoInstall(release) ? t('upd.updateNow') : t('upd.download')}
      </button>
      {progress === null && (
        <button className="icon-btn" title={t('perm.notNow')} onClick={() => useUpdateStore.setState({ later: release.version })}>
          <X size={16} />
        </button>
      )}
    </div>
  );
}
