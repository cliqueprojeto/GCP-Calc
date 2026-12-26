//! Permissões do sistema (microfone e notificações) e avisos nativos no macOS.
//!
//! No macOS o estado vem do próprio sistema: o pedido aparece uma única vez e, depois
//! disso, só os Ajustes do Sistema mudam a resposta. Nos outros computadores os comandos
//! devolvem "unsupported" e o app usa o caminho comum (webview e plugin).

type R<T> = Result<T, String>;

/// Situação atual: granted, denied, prompt ou unsupported.
#[tauri::command]
pub async fn perm_state(kind: String) -> R<String> {
    run(move || imp::state(&kind)).await
}

/// Mostra o pedido do sistema (se ainda não foi respondido) e devolve a escolha.
#[tauri::command]
pub async fn perm_request(kind: String) -> R<String> {
    run(move || imp::request(&kind)).await
}

/// Abre os Ajustes do Sistema direto na permissão pedida.
#[tauri::command]
pub async fn perm_open_settings(kind: String) -> R<()> {
    run(move || imp::open_settings(&kind)).await?
}

/// Mostra uma notificação; devolve falso se este sistema usa o caminho comum.
#[tauri::command]
pub async fn notify_show(id: String, title: String, body: String) -> R<bool> {
    run(move || imp::notify(&id, &title, &body)).await
}

async fn run<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

pub fn setup() {
    imp::setup();
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn setup() {}
    pub fn state(_: &str) -> String {
        "unsupported".into()
    }
    pub fn request(_: &str) -> String {
        "unsupported".into()
    }
    pub fn open_settings(_: &str) -> Result<(), String> {
        Err("unsupported".into())
    }
    pub fn notify(_: &str, _: &str, _: &str) -> bool {
        false
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, ProtocolObject};
    use objc2::{class, define_class, msg_send, AnyThread};
    use objc2_foundation::{NSBundle, NSError, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationSettings, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use std::ptr::NonNull;
    use std::sync::mpsc::channel;
    use std::time::Duration;

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeAudio: &'static NSString;
    }

    /// A pessoa pode demorar para responder ao pedido.
    const ANSWER: Duration = Duration::from_secs(180);
    const QUICK: Duration = Duration::from_secs(5);

    define_class!(
        // SAFETY: NSObject não impõe requisitos às subclasses e a classe não guarda estado.
        #[unsafe(super(NSObject))]
        #[name = "GCPCalcNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // sem isto o macOS não mostra o aviso quando o app está em primeiro plano
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(&self, _c: &UNUserNotificationCenter, _n: &UNNotification, done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>) {
                // Alert (10.14+) em vez de Banner|List (11+): o app aceita o macOS 10.15
                #[allow(deprecated)]
                done.call((UNNotificationPresentationOptions::Alert | UNNotificationPresentationOptions::Sound,));
            }
        }
    );

    /// A central só existe para um programa instalado (.app); fora dele o macOS encerra o processo.
    fn center() -> Option<Retained<UNUserNotificationCenter>> {
        let bundle = NSBundle::mainBundle();
        bundle.bundleIdentifier()?;
        bundle.bundlePath().to_string().ends_with(".app").then(UNUserNotificationCenter::currentNotificationCenter)
    }

    pub fn setup() {
        if let Some(c) = center() {
            let d: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
            c.setDelegate(Some(ProtocolObject::from_ref(&*d)));
            // a central guarda só uma referência fraca: o objeto vive até o app fechar
            std::mem::forget(d);
        }
    }

    fn mic_state() -> &'static str {
        let s: isize = unsafe { msg_send![class!(AVCaptureDevice), authorizationStatusForMediaType: AVMediaTypeAudio] };
        match s {
            0 => "prompt",
            3 => "granted",
            _ => "denied", // negado pela pessoa ou restrito pelo administrador
        }
    }

    fn notify_state() -> &'static str {
        let Some(c) = center() else { return "unsupported" };
        let (tx, rx) = channel();
        let done = RcBlock::new(move |s: NonNull<UNNotificationSettings>| {
            let _ = tx.send(unsafe { s.as_ref() }.authorizationStatus());
        });
        c.getNotificationSettingsWithCompletionHandler(&done);
        match rx.recv_timeout(QUICK) {
            Ok(UNAuthorizationStatus::NotDetermined) => "prompt",
            Ok(UNAuthorizationStatus::Denied) => "denied",
            Ok(_) => "granted",
            Err(_) => "unsupported",
        }
    }

    pub fn state(kind: &str) -> String {
        match kind {
            "mic" => mic_state(),
            "notify" => notify_state(),
            _ => "unsupported",
        }
        .into()
    }

    pub fn request(kind: &str) -> String {
        if state(kind) != "prompt" {
            return state(kind);
        }
        let (tx, rx) = channel();
        if kind == "mic" {
            let done = RcBlock::new(move |_ok: Bool| {
                let _ = tx.send(());
            });
            unsafe {
                let _: () = msg_send![class!(AVCaptureDevice), requestAccessForMediaType: AVMediaTypeAudio, completionHandler: &*done];
            }
        } else if let Some(c) = center() {
            let done = RcBlock::new(move |_ok: Bool, err: *mut NSError| {
                if let Some(e) = unsafe { err.as_ref() } {
                    eprintln!("notificações: {}", e.localizedDescription());
                }
                let _ = tx.send(());
            });
            let opts = UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound | UNAuthorizationOptions::Badge;
            c.requestAuthorizationWithOptions_completionHandler(opts, &done);
        }
        let _ = rx.recv_timeout(ANSWER);
        state(kind)
    }

    pub fn open_settings(kind: &str) -> Result<(), String> {
        let url = match kind {
            "mic" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone".to_string(),
            "notify" => {
                let id = NSBundle::mainBundle().bundleIdentifier().map(|s| s.to_string()).unwrap_or_default();
                format!("x-apple.systempreferences:com.apple.preference.notifications?id={id}")
            }
            _ => return Err("unsupported".into()),
        };
        std::process::Command::new("open").arg(url).status().map(|_| ()).map_err(|e| e.to_string())
    }

    pub fn notify(id: &str, title: &str, body: &str) -> bool {
        if notify_state() != "granted" {
            return false;
        }
        let Some(c) = center() else { return false };
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));
        let req = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(id), &content, None);
        let (tx, rx) = channel();
        let done = RcBlock::new(move |err: *mut NSError| {
            let _ = tx.send(err.is_null());
        });
        c.addNotificationRequest_withCompletionHandler(&req, Some(&done));
        rx.recv_timeout(QUICK).unwrap_or(false)
    }
}
