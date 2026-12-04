# Antigravity Computer Use Dual-Engine Guardrails

1. **Layer First, GUI Last**: Prefer CLI/API (`gh`, `lark-cli`, shell), browser tools, or AppleScript before desktop GUI automation.
2. **Dual-Engine Routing**:
   - Use **`cua-driver`** for background `launch_app`, `list_windows`, `get_window_state(since:"latest")`, `invoke_menu`, `agent_display` virtual screen isolation, `run_script` multi-step batching, `zoom` two-stage visual precision clicks, and `start_recording` / `stop_recording` diagnostics.
   - Use **`cua-turbo`** for sandboxed macOS Save/Save As panels, overwrite confirmation (`ax_gone` + `file_sig`), Qt/sparse-AX apps (WPS/WeChat/Feishu) with `app_profile` / `vhid-click` / `OmniParser`, and transient-focus editing (`paste` without stealing focus).
3. **Never Trust Dispatch Alone**: `ok:true` or `Sent, effect not verified` is NOT proof of success. Verify via `verified:true` (`L3_durable` / `L2_state`), `since:"latest"` delta, `list_windows`, or file mtime/size.
4. **5-Level Safety Classification**:
   - **`captcha_antibot` (`hard_block`)**: NEVER solve, click through, or bypass CAPTCHAs or anti-bot checks — pause and hand over to the user.
   - **`financial_payment` / `irreversible_destructive` / `external_communication` / `auth_credentials` (`confirm`)**: Always get explicit user confirmation before executing on either engine.
5. **Visual & Context Hygiene**: Prefer `include_screenshot: false` + `since: "latest"` for routine checks. Only capture screenshots or use `zoom` when targeting custom-drawn/canvas UI or doing final verification.
