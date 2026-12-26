/**
 * Permissões do app (microfone e notificações): pedidas juntas no primeiro uso e
 * lembradas nas configurações. No Android, a atividade nativa também pede ao abrir.
 */
import { invoke } from '@tauri-apps/api/core';
import { isMacApp, isMobile, isTauri } from './platform';

export type PermState = 'granted' | 'denied' | 'prompt' | 'unsupported';
export type PermKind = 'mic' | 'notify';

/** macOS: estado e pedido reais do sistema (núcleo nativo). */
const macPerm = (cmd: 'perm_state' | 'perm_request', kind: PermKind) => invoke<PermState>(cmd, { kind }).catch((): PermState => 'unsupported');

/** Dá para abrir a tela certa das configurações do sistema? */
export const canOpenPermSettings = isMacApp;
export const openPermSettings = (kind: PermKind) => invoke<void>('perm_open_settings', { kind });

/**
 * Libera o microfone antes de gravar. No Mac o pedido do sistema aparece aqui; se a pessoa já
 * negou uma vez, o macOS não pergunta mais, então abre os Ajustes na tela do microfone.
 */
export async function ensureMic(): Promise<boolean> {
  if (!isMacApp) return true;
  const before = await micState();
  if (before === 'granted') return true;
  const now = before === 'prompt' ? await requestMic() : before;
  if (now === 'denied' && before === 'denied') await openPermSettings('mic').catch(() => undefined);
  return now !== 'denied';
}

type Native = { permission?(n: string): string; requestPermissions?(): void; permissionsPending?(): boolean; allGranted?(): boolean };
export const native = () => (window as unknown as { GcpNative?: Native }).GcpNative;

/** Android: tudo já liberado pelo sistema? */
export const nativeAllGranted = () => !!native()?.allGranted?.();

export async function micState(): Promise<PermState> {
  if (isMacApp) return macPerm('perm_state', 'mic');
  const n = native();
  if (n?.permission) return n.permission('mic') === 'granted' ? 'granted' : 'prompt';
  if (!navigator.mediaDevices?.getUserMedia) return 'unsupported';
  try {
    const r = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    return r.state as PermState;
  } catch {
    return 'prompt';
  }
}

export async function requestMic(): Promise<PermState> {
  if (isMacApp) return macPerm('perm_request', 'mic');
  if (isMobile && native()?.requestPermissions) return (await requestAll()).mic;
  if (!navigator.mediaDevices?.getUserMedia) return 'unsupported';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return 'granted';
  } catch {
    return 'denied';
  }
}

export async function notifyState(): Promise<PermState> {
  if (isMacApp) return macPerm('perm_state', 'notify');
  if (isTauri) {
    try {
      const { isPermissionGranted } = await import('@tauri-apps/plugin-notification');
      return (await isPermissionGranted()) ? 'granted' : 'prompt';
    } catch {
      return 'unsupported';
    }
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission === 'default' ? 'prompt' : (Notification.permission as PermState);
}

export async function requestNotify(): Promise<PermState> {
  if (isMacApp) return macPerm('perm_request', 'notify');
  if (isMobile && native()?.requestPermissions) return (await requestAll()).notify;
  if (isTauri) {
    try {
      const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
      if (await isPermissionGranted()) return 'granted';
      return (await requestPermission()) === 'granted' ? 'granted' : 'denied';
    } catch {
      return 'unsupported';
    }
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  const r = await Notification.requestPermission();
  return r === 'default' ? 'prompt' : (r as PermState);
}

/**
 * Pede tudo de uma vez. No Android: uma única janela do sistema (microfone, câmera e
 * notificações) e o resultado vem do próprio Android — sem pedidos repetidos ou simultâneos,
 * que faziam o app fechar.
 */
export async function requestAll(): Promise<{ mic: PermState; notify: PermState }> {
  const n = native();
  if (isMobile && n?.requestPermissions) {
    if (!n.allGranted?.()) {
      n.requestPermissions();
      // espera a janela abrir e fechar (até 2 minutos)
      await new Promise((r) => setTimeout(r, 600));
      for (let i = 0; i < 240 && n.permissionsPending?.(); i++) await new Promise((r) => setTimeout(r, 500));
    }
    const st = (k: string): PermState => (n.permission?.(k) === 'granted' ? 'granted' : 'denied');
    return { mic: st('mic'), notify: st('notify') };
  }
  const notify = await requestNotify();
  const mic = await requestMic();
  return { mic, notify };
}
