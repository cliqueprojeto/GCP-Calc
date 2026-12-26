/**
 * Atualizações a partir das releases do GitHub: confere a versão mais nova,
 * escolhe o instalador deste sistema, baixa, confere o SHA-256 e instala.
 */
import { invoke } from '@tauri-apps/api/core';
import { APP_VERSION, isDesktop, isTauri, netFetch, openUrl, platformInfo } from './platform';
import { flushSave, useData } from '../store/data';
import type { UpdateFrequency } from './types';

export const REPO = 'cliqueprojeto/GCP-Calc';
export const RELEASES_URL = `https://github.com/${REPO}/releases`;

export interface ReleaseInfo {
  version: string;
  name: string;
  notes: string;
  url: string;
  published: string;
  asset?: { name: string; url: string; sha256Url: string; size: number };
}

export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Escolhe o instalador certo para este sistema entre os arquivos da release. */
export function pickAsset(assets: { name: string; browser_download_url: string; size: number }[], os: string, arch: string, pkg: string) {
  let re: RegExp | null = null;
  if (os === 'android') re = /Android\.apk$/i;
  else if (os === 'ios') re = /iOS\.ipa$/i;
  else if (os === 'windows') re = /Windows-x64-Setup\.exe$/i;
  else if (os === 'macos') re = arch === 'aarch64' ? /macOS-arm64\.dmg$/i : /macOS-x86_64\.dmg$/i;
  else if (os === 'linux') re = pkg === 'rpm' ? /\.x86_64\.rpm$/ : pkg === 'arch' ? /\.pkg\.tar\.zst$/ : /_amd64\.deb$/;
  if (!re) return undefined;
  const a = assets.find((x) => re!.test(x.name));
  if (!a) return undefined;
  const sha = assets.find((x) => x.name === a.name + '.sha256');
  if (!sha) return undefined;
  return { name: a.name, url: a.browser_download_url, sha256Url: sha.browser_download_url, size: a.size };
}

export async function fetchLatest(): Promise<ReleaseInfo> {
  const res = await netFetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GCP-Calc' },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  const r = await res.json();
  const info = await platformInfo();
  return {
    version: String(r.tag_name || '').replace(/^v/, ''),
    name: r.name || r.tag_name,
    notes: r.body || '',
    url: r.html_url,
    published: r.published_at,
    asset: pickAsset(r.assets || [], info.os, info.arch, info.package),
  };
}

export type CheckResult = { status: 'available'; release: ReleaseInfo } | { status: 'latest' } | { status: 'error'; error: string };

export async function checkForUpdate(): Promise<CheckResult> {
  try {
    const rel = await fetchLatest();
    useData.getState().setSettings({ lastUpdateCheck: Date.now() });
    if (rel.version && compareVersions(rel.version, APP_VERSION) > 0) return { status: 'available', release: rel };
    return { status: 'latest' };
  } catch (e) {
    return { status: 'error', error: String(e) };
  }
}

const INTERVALS: Record<UpdateFrequency, number> = {
  startup: 0,
  daily: 86400_000,
  weekly: 7 * 86400_000,
  biweekly: 14 * 86400_000,
  monthly: 30 * 86400_000,
  never: Infinity,
};

export function isCheckDue(minGap = 0): boolean {
  const { updateFrequency, lastUpdateCheck } = useData.getState().settings;
  if (updateFrequency === 'never') return false;
  return Date.now() - lastUpdateCheck >= Math.max(INTERVALS[updateFrequency], minGap);
}

type ApkNative = { updateApk?(url: string, sha256: string): void };
const apkNative = () => (typeof window !== 'undefined' ? (window as unknown as { GcpNative?: ApkNative }).GcpNative : undefined);
/** Android a partir da 1.13: o próprio app baixa e instala a atualização por cima. */
export const canUpdateApkInApp = () => typeof apkNative()?.updateApk === 'function';

export const canAutoInstall = (rel: ReleaseInfo) => !!rel.asset && (isDesktop || (/Android\.apk$/i.test(rel.asset.name) && canUpdateApkInApp()));

/** Android: baixa o APK dentro do app (conferindo o SHA-256) e abre o instalador do sistema. */
async function installApkInApp(rel: ReleaseInfo, onProgress: (received: number, total: number) => void) {
  const shaText = await (await netFetch(rel.asset!.sha256Url)).text();
  const sha = shaText.trim().split(/\s+/)[0] ?? '';
  return new Promise<string>((resolve, reject) => {
    const w = window as unknown as { __gcpUpdate?: (e: { state: string; received: number; total: number; error: string }) => void };
    w.__gcpUpdate = (e) => {
      if (e.state === 'progress' || e.state === 'downloaded') onProgress(e.received, e.total || rel.asset!.size);
      else if (e.state === 'installing' || e.state === 'permission') {
        delete w.__gcpUpdate;
        resolve(e.state);
      } else if (e.state === 'error') {
        delete w.__gcpUpdate;
        reject(new Error(e.error === 'checksum' ? 'SHA-256' : e.error));
      }
    };
    apkNative()!.updateApk!(rel.asset!.url, sha);
  });
}

export async function downloadAndInstall(rel: ReleaseInfo, onProgress: (received: number, total: number) => void) {
  if (!rel.asset) throw new Error('unsupported');
  if (!isDesktop) {
    if (/Android\.apk$/i.test(rel.asset.name) && canUpdateApkInApp()) return installApkInApp(rel, onProgress);
    // iPhone/iPad (.ipa) e versões antigas do app Android: abre o arquivo da release
    await openUrl(rel.asset.url);
    return '';
  }
  const { listen } = await import('@tauri-apps/api/event');
  const un = await listen<{ received: number; total: number }>('update-progress', (e) => onProgress(e.payload.received, e.payload.total));
  try {
    const info = await platformInfo();
    // o app fecha para trocar de versão: grava tudo antes
    await flushSave();
    const path = await invoke<string>('update_download', { url: rel.asset.url, sha256Url: rel.asset.sha256Url, fileName: rel.asset.name });
    await invoke('update_install', { path, kind: info.package });
    return path;
  } finally {
    un();
  }
}

export const updaterAvailable = isTauri;
