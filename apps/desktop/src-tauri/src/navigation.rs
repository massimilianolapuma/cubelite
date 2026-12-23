//! No window leaves the app (defence in depth): a navigation to any address
//! but the app's own page is refused, for the main window and the log
//! pop-outs alike. A link to a web page opens in the browser, from Rust.
//!
//! Only a navigation inside a window is seen here. The app opens no page in a
//! new window: the page has no such link and no `window.open`.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, Url};

/// Refuses every window a navigation away from the app's own page.
pub fn stay_in_app<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("stay-in-app")
        .on_navigation(|webview, url| {
            // The dev server serves the page under `tauri dev` only, whatever
            // the profile: `--release` there, or a package built `--debug`.
            let dev_server = if tauri::is_dev() {
                webview.config().build.dev_url.as_ref()
            } else {
                None
            };
            let stays = is_own_page(url, cfg!(windows), dev_server);
            if !stays {
                eprintln!("navigation refused: {}", url.origin().ascii_serialization());
            }
            stays
        })
        .build()
}

/// Whether `url` is the app's own page: `tauri://localhost` where the webview
/// takes a scheme of its own (macOS, Linux), `http://tauri.localhost` on
/// `windows`, or `dev_server`, when there is one.
fn is_own_page(url: &Url, windows: bool, dev_server: Option<&Url>) -> bool {
    let same = |page: &Url| {
        url.scheme() == page.scheme()
            && url.host_str() == page.host_str()
            && url.port_or_known_default() == page.port_or_known_default()
    };
    let packaged = if windows {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    Url::parse(packaged).is_ok_and(|page| same(&page)) || dev_server.is_some_and(same)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::plugin::Plugin;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};
    use tauri::WebviewWindowBuilder;

    fn url(text: &str) -> Url {
        text.parse().expect("url")
    }

    const ELSEWHERE: &[&str] = &[
        "https://example.com/",
        "https://tauri.localhost.example.com/",
        "http://localhost/",
        "http://localhost:3000/",
        "https://localhost:5173/",
        "http://127.0.0.1:5173/",
        "tauri://other/",
        "asset://localhost/etc/passwd",
        "ipc://localhost/x",
        "file:///etc/passwd",
        "data:text/html,x",
        "javascript:alert(1)",
        "about:blank",
    ];

    #[test]
    fn macos_and_linux_stay_on_the_app_s_own_scheme() {
        for page in [
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/?logWindow=shop%2Fapi-0",
            "tauri://localhost/index.html#x",
        ] {
            assert!(is_own_page(&url(page), false, None), "{page}");
        }
        assert!(!is_own_page(&url("http://tauri.localhost/"), false, None));
        assert!(!is_own_page(&url("tauri://localhost:81/"), false, None));
    }

    #[test]
    fn windows_stays_on_the_app_s_own_host() {
        for page in [
            "http://tauri.localhost/",
            "http://tauri.localhost/?logWindow=shop%2Fapi-0",
        ] {
            assert!(is_own_page(&url(page), true, None), "{page}");
        }
        assert!(!is_own_page(&url("tauri://localhost/"), true, None));
        assert!(!is_own_page(&url("http://tauri.localhost:81/"), true, None));
    }

    #[test]
    fn anywhere_else_is_refused_on_every_system() {
        let dev = url("http://localhost:5173");
        for page in ELSEWHERE {
            for windows in [false, true] {
                assert!(!is_own_page(&url(page), windows, None), "{page}");
                assert!(!is_own_page(&url(page), windows, Some(&dev)), "{page}");
            }
        }
    }

    #[test]
    fn the_dev_server_is_the_app_s_page_only_where_there_is_one() {
        let dev = url("http://localhost:5173");
        let page = url("http://localhost:5173/?logWindow=shop%2Fapi-0");
        for windows in [false, true] {
            assert!(is_own_page(&page, windows, Some(&dev)));
            assert!(!is_own_page(&page, windows, None), "a release build");
        }
    }

    #[test]
    fn the_plugin_takes_the_dev_server_where_tauri_loads_the_page_from_it() {
        // Fails on `debug_assertions` in a test build without them.
        let mut context = mock_context(noop_assets());
        context.config_mut().build.dev_url = Some(url("http://localhost:5173"));
        let app = mock_builder().build(context).expect("app");
        let window = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("window");
        let mut plugin = stay_in_app::<MockRuntime>();
        let page = url("http://localhost:5173/");
        assert_eq!(
            plugin.on_navigation(window.as_ref(), &page),
            tauri::is_dev()
        );
    }

    #[test]
    fn the_plugin_asks_for_every_window() {
        let app = mock_builder()
            .build(mock_context(noop_assets()))
            .expect("app");
        let mut plugin = stay_in_app::<MockRuntime>();
        let own = if cfg!(windows) {
            "http://tauri.localhost/"
        } else {
            "tauri://localhost/"
        };
        for label in ["main", "logs-shop/api-0"] {
            let window = WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .expect("window");
            let mut goes = |to: &str| plugin.on_navigation(window.as_ref(), &url(to));
            assert!(goes(own), "{label}");
            assert!(!goes("https://example.com/"), "{label}");
        }
    }
}
