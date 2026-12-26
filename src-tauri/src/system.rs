//! Dados do app, arquivos, OAuth por loopback (Google Drive) e atualizações.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

type R<T> = Result<T, String>;

// ---------------------------------------------------------------- arquivos

#[tauri::command]
pub fn read_text_file(path: String) -> R<String> {
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> R<()> {
    std::fs::write(path, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn write_binary_file(path: String, base64_data: String) -> R<()> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data)
        .map_err(|e| e.to_string())?;
    std::fs::write(path, bytes).map_err(|e| e.to_string())
}

/// Nome seguro para os documentos do app (data, settings, rates).
fn doc_path(app: &AppHandle, name: &str) -> R<PathBuf> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("nome inválido".into());
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

/// Lê um documento JSON do diretório de dados do app.
#[tauri::command]
pub fn data_load(app: AppHandle, name: String) -> R<Option<String>> {
    let path = doc_path(&app, &name)?;
    if !path.exists() {
        // recupera a cópia anterior se a última gravação foi interrompida
        let bak = path.with_extension("json.bak");
        if bak.exists() {
            return std::fs::read_to_string(bak).map(Some).map_err(|e| e.to_string());
        }
        return Ok(None);
    }
    std::fs::read_to_string(path).map(Some).map_err(|e| e.to_string())
}

/// Grava um documento JSON de forma atômica (arquivo temporário + renomear), mantendo uma cópia.
#[tauri::command]
pub fn data_save(app: AppHandle, name: String, contents: String) -> R<()> {
    let path = doc_path(&app, &name)?;
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(contents.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    if path.exists() {
        let _ = std::fs::copy(&path, path.with_extension("json.bak"));
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct PlatformInfo {
    os: String,
    arch: String,
    package: String,
    version: String,
    data_dir: String,
}

#[tauri::command]
pub fn platform_info(app: AppHandle) -> PlatformInfo {
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    PlatformInfo {
        os: std::env::consts::OS.to_string(),
        arch: real_arch(),
        package: linux_package_kind(),
        version: app.package_info().version.to_string(),
        data_dir,
    }
}

/// Processador de verdade: num Mac M com a versão Intel (Rosetta), a atualização passa a ser a nativa.
fn real_arch() -> String {
    #[cfg(target_os = "macos")]
    if std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "sysctl.proc_translated"])
        .output()
        .is_ok_and(|o| o.stdout.starts_with(b"1"))
    {
        return "aarch64".into();
    }
    std::env::consts::ARCH.to_string()
}

/// Descobre por qual gerenciador o app foi instalado (deb, rpm ou pacman).
fn linux_package_kind() -> String {
    if std::env::consts::OS != "linux" {
        return String::new(); // Android, Windows e macOS não usam gerenciador de pacotes
    }
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    let ok = |cmd: &str, args: &[&str]| {
        std::process::Command::new(cmd)
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    if ok("pacman", &["-Qo", &exe]) {
        "arch".into()
    } else if ok("dpkg", &["-S", &exe]) {
        "deb".into()
    } else if ok("rpm", &["-qf", &exe]) {
        "rpm".into()
    } else if ok("pacman", &["--version"]) {
        "arch".into()
    } else if ok("dpkg", &["--version"]) {
        "deb".into()
    } else if ok("rpm", &["--version"]) {
        "rpm".into()
    } else {
        "unknown".into()
    }
}

// ------------------------------------------------------------------- OAuth

#[derive(Default)]
pub struct OAuthState(pub Arc<Mutex<HashMap<u16, Option<String>>>>);

const OAUTH_PAGE: &str = "<!doctype html><html><head><meta charset='utf-8'><title>GCP-Calc</title>\
<style>body{font-family:system-ui,sans-serif;background:#0f1020;color:#e8e8f5;display:grid;place-items:center;height:100vh;margin:0}\
.c{text-align:center;padding:40px;border-radius:20px;background:#1a1b33;border:1px solid #2c2e52}h1{font-size:22px}</style></head>\
<body><div class='c'><h1>&#10003; GCP-Calc</h1><p>Conta conectada. Você já pode fechar esta janela.</p>\
<p style='opacity:.7'>Account connected. You can close this window. · Cuenta conectada. Ya puede cerrar esta ventana.</p></div></body></html>";

/// Abre um servidor local temporário e devolve a porta para o redirect do OAuth.
#[tauri::command]
pub fn oauth_start(state: tauri::State<OAuthState>) -> R<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let map = state.0.clone();
    map.lock().map_err(|e| e.to_string())?.insert(port, None);
    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(300);
        while Instant::now() < deadline {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    if path.starts_with("/favicon") {
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
                        continue;
                    }
                    let body = OAUTH_PAGE.as_bytes();
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(body);
                    if let Ok(mut m) = map.lock() {
                        m.insert(port, Some(format!("http://127.0.0.1:{}{}", port, path)));
                    }
                    return;
                }
                Err(_) => std::thread::sleep(Duration::from_millis(150)),
            }
        }
    });
    Ok(port)
}

/// Consulta se o navegador já voltou ao redirect (o JS chama em intervalos).
#[tauri::command]
pub fn oauth_result(app: AppHandle, state: tauri::State<OAuthState>, port: u16) -> R<Option<String>> {
    let mut m = state.0.lock().map_err(|e| e.to_string())?;
    let v = m.get(&port).cloned().flatten();
    if v.is_some() {
        m.remove(&port);
        // login concluído no navegador: traz o app de volta para a frente
        #[cfg(desktop)]
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.set_focus();
        }
        #[cfg(mobile)]
        let _ = &app;
    }
    Ok(v)
}

// ------------------------------------------------------------ atualizações

#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: u64,
}

/// Baixa o instalador da release, confere o SHA-256 publicado e devolve o caminho.
#[tauri::command]
pub async fn update_download(app: AppHandle, url: String, sha256_url: String, file_name: String) -> R<String> {
    use tauri_plugin_http::reqwest;
    let client = reqwest::Client::builder()
        .user_agent("GCP-Calc-Updater")
        .build()
        .map_err(|e| e.to_string())?;

    let expected = client
        .get(&sha256_url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;
    let expected = expected.split_whitespace().next().unwrap_or("").to_lowercase();
    if expected.len() != 64 {
        return Err("checksum inválido".into());
    }

    let mut resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    let total = resp.content_length().unwrap_or(0);
    let safe_name: String = file_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
        .collect();
    let dir: PathBuf = std::env::temp_dir().join("gcp-calc-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(if safe_name.is_empty() { "update.bin".to_string() } else { safe_name });
    let mut file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        hasher.update(&chunk);
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
        if last_emit.elapsed() > Duration::from_millis(120) {
            let _ = app.emit("update-progress", Progress { received, total });
            last_emit = Instant::now();
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    let _ = app.emit("update-progress", Progress { received, total });
    let got = hex::encode(hasher.finalize());
    if got != expected {
        let _ = std::fs::remove_file(&path);
        return Err(format!("SHA-256 não confere (esperado {expected}, obtido {got})"));
    }
    Ok(path.to_string_lossy().to_string())
}

/// Instala o pacote baixado e encerra o aplicativo quando necessário.
#[tauri::command]
pub async fn update_install(app: AppHandle, path: String, kind: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || install(app, path, kind))
        .await
        .map_err(|e| e.to_string())?
}

/// Copia o app novo de dentro do .dmg para o lado do atual, confere e só então troca os dois.
/// $1 = .dmg · $2 = destino · $3 = identificador esperado
#[cfg(target_os = "macos")]
const MAC_SWAP: &str = r#"
set -e
MNT=$(mktemp -d /tmp/gcp-calc-dmg.XXXXXX)
NEW="$(dirname "$2")/.gcp-calc-novo-$$.app"
OLD="$(dirname "$2")/.gcp-calc-anterior-$$.app"
trap 'hdiutil detach "$MNT" -quiet -force >/dev/null 2>&1 || true; rmdir "$MNT" 2>/dev/null || true; rm -rf "$NEW"' EXIT
hdiutil attach "$1" -nobrowse -readonly -noautoopen -mountpoint "$MNT" -quiet
SRC="$MNT/GCP-Calc.app"
ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$SRC/Contents/Info.plist")
[ "$ID" = "$3" ] || { echo "aplicativo inesperado: $ID" >&2; exit 3; }
ditto "$SRC" "$NEW"
codesign --verify --deep --strict "$NEW"
if [ -e "$2" ]; then mv "$2" "$OLD"; fi
mv "$NEW" "$2" || { [ -e "$OLD" ] && mv "$OLD" "$2"; exit 4; }
rm -rf "$OLD"
"#;

/// Onde instalar: no lugar do app atual ou, se ele roda do .dmg ou de uma pasta temporária, em Aplicativos.
#[cfg(target_os = "macos")]
fn mac_target(exe: &std::path::Path) -> PathBuf {
    let bundle = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app"));
    match bundle {
        Some(b) if !b.starts_with("/Volumes") && !b.to_string_lossy().contains("/AppTranslocation/") => b.to_path_buf(),
        _ => PathBuf::from("/Applications/GCP-Calc.app"),
    }
}

#[cfg(target_os = "macos")]
fn mac_swap(dmg: &str, target: &std::path::Path, id: &str) -> R<()> {
    let out = std::process::Command::new("/bin/sh")
        .args(["-c", MAC_SWAP, "gcp-calc", dmg])
        .arg(target)
        .arg(id)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn install(app: AppHandle, path: String, kind: String) -> R<()> {
    use std::process::Command;
    match std::env::consts::OS {
        "windows" => {
            Command::new(&path).spawn().map_err(|e| e.to_string())?;
            app.exit(0);
        }
        "macos" => {
            #[cfg(target_os = "macos")]
            {
                let target = mac_target(&std::env::current_exe().map_err(|e| e.to_string())?);
                if let Err(e) = mac_swap(&path, &target, &app.config().identifier) {
                    // sem permissão na pasta, por exemplo: abre o .dmg para arrastar
                    eprintln!("atualização: {e}");
                    Command::new("open").arg(&path).spawn().map_err(|e| e.to_string())?;
                    return Err("manual-dmg".into());
                }
                // espera este processo fechar e abre a versão nova
                Command::new("/bin/sh")
                    .args(["-c", "while kill -0 \"$1\" 2>/dev/null; do sleep 0.2; done; open \"$2\"", "gcp-calc"])
                    .arg(std::process::id().to_string())
                    .arg(&target)
                    .spawn()
                    .map_err(|e| e.to_string())?;
                app.exit(0);
            }
        }
        _ => {
            let args: Vec<String> = match kind.as_str() {
                "deb" => vec!["apt-get".into(), "install".into(), "-y".into(), path.clone()],
                "rpm" => {
                    if Command::new("dnf").arg("--version").output().is_ok() {
                        vec!["dnf".into(), "install".into(), "-y".into(), path.clone()]
                    } else {
                        vec!["zypper".into(), "--non-interactive".into(), "install".into(), path.clone()]
                    }
                }
                "arch" => vec!["pacman".into(), "-U".into(), "--noconfirm".into(), path.clone()],
                _ => vec![],
            };
            let ok = !args.is_empty()
                && Command::new("pkexec")
                    .args(&args)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
            if ok {
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let _ = Command::new(exe).spawn();
                app.exit(0);
            } else {
                // Sem pkexec: abre o pacote no instalador gráfico da distribuição.
                Command::new("xdg-open").arg(&path).spawn().map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn destino_da_atualizacao() {
        let t = |p: &str| mac_target(std::path::Path::new(p)).to_string_lossy().to_string();
        assert_eq!(t("/Users/a/Meus Apps/GCP-Calc.app/Contents/MacOS/gcp-calc"), "/Users/a/Meus Apps/GCP-Calc.app");
        assert_eq!(t("/Volumes/GCP-Calc/GCP-Calc.app/Contents/MacOS/gcp-calc"), "/Applications/GCP-Calc.app");
        assert_eq!(t("/private/var/folders/x/AppTranslocation/Y/d/GCP-Calc.app/Contents/MacOS/gcp-calc"), "/Applications/GCP-Calc.app");
    }

    /// Precisa de um .dmg gerado: GCP_TEST_DMG=/caminho/GCP-Calc.dmg cargo test -- --ignored
    #[test]
    #[ignore]
    fn troca_o_app_pelo_do_dmg() {
        let dmg = std::env::var("GCP_TEST_DMG").unwrap();
        let dir = std::env::temp_dir().join(format!("gcp calc teste {}", std::process::id()));
        let app = dir.join("GCP-Calc.app");
        std::fs::create_dir_all(app.join("Contents")).unwrap();
        std::fs::write(app.join("Contents/antigo"), "x").unwrap();
        // identificador errado: não mexe no app instalado
        assert!(mac_swap(&dmg, &app, "outro.app").is_err());
        assert!(app.join("Contents/antigo").exists());
        mac_swap(&dmg, &app, "br.com.gestaoculturalpro.calc").unwrap();
        assert!(app.join("Contents/MacOS/gcp-calc").exists());
        assert!(!app.join("Contents/antigo").exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
