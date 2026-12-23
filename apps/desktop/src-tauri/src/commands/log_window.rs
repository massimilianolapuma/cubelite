//! The end of a log pop-out's window. Tauri's own `destroy` and `close` take
//! the label of any window, so a pop-out has no permission for them: it asks
//! here, and only the window that asks is closed.

use tauri::{Runtime, WebviewWindow};

use super::is_log_popout;

/// The refusal to any window but a log pop-out.
const NOT_A_LOG_WINDOW: &str = "Only a log window closes this way.";

/// Close the log pop-out that calls this. The close request is not sent again:
/// the page has given its log back, or was told not to.
#[tauri::command]
pub async fn close_log_window<R: Runtime>(window: WebviewWindow<R>) -> Result<(), String> {
    if !is_log_popout(window.label()) {
        return Err(NOT_A_LOG_WINDOW.to_string());
    }
    window.destroy().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};
    use tauri::ipc::CallbackFn;
    use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::WebviewWindowBuilder;

    use super::*;

    #[test]
    fn only_a_log_window_closes_this_way_and_what_it_names_does_not_count() {
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![close_log_window])
            .build(mock_context(noop_assets()))
            .expect("app");
        let ask = |label: &str| -> Result<(), Value> {
            let window = WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .expect("window");
            get_ipc_response(
                &window,
                InvokeRequest {
                    cmd: "close_log_window".to_string(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: if cfg!(windows) {
                        "http://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .expect("url"),
                    body: json!({ "label": "main", "window": "main" }).into(),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ())
        };
        assert_eq!(ask("main"), Err(json!(NOT_A_LOG_WINDOW)));
        assert_eq!(ask("other"), Err(json!(NOT_A_LOG_WINDOW)));
        assert_eq!(ask("logs-shop/api-0"), Ok(()));
    }
}
