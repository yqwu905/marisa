use anyhow::{ensure, Context, Result};
use percent_encoding::percent_decode_str;
use reqwest::Url;
#[cfg(not(windows))]
use std::process::Command;

pub fn validate_external_url(raw: &str) -> Result<String> {
    ensure!(
        !raw.bytes().any(|byte| byte.is_ascii_control()),
        "External URL contains a control character"
    );
    let raw = raw.trim_matches(' ');
    let url = Url::parse(raw).context("Invalid external URL")?;
    match url.scheme() {
        "http" | "https" => ensure!(
            url.host_str().is_some_and(|host| !host.is_empty()),
            "External URL has no host"
        ),
        "mailto" => {
            ensure!(
                url.cannot_be_a_base() && !url.path().is_empty(),
                "Mail link has no recipient"
            );
            let recipient = percent_decode_str(url.path()).decode_utf8()?;
            ensure!(
                !raw.chars().any(char::is_whitespace)
                    && !recipient
                        .chars()
                        .any(|c| c.is_control() || c.is_whitespace()),
                "Mail link contains whitespace or a control character"
            );
        }
        _ => anyhow::bail!("Unsupported external URL scheme"),
    }
    ensure!(
        !url.as_str()
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte.is_ascii_whitespace()),
        "External URL contains whitespace or a control character"
    );
    Ok(url.into())
}

pub fn open_external(raw: &str) -> Result<()> {
    open(&validate_external_url(raw)?)
}

#[cfg(windows)]
pub fn open(url: &str) -> Result<()> {
    use std::{ffi::c_void, ptr::null};

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            window: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show_command: i32,
        ) -> *mut c_void;
    }

    ensure!(!url.contains('\0'), "URL contains a NUL character");
    let url: Vec<u16> = url.encode_utf16().chain([0]).collect();
    // Pass the entire URL as the item to open, without a rundll32 command line.
    // The URL is NUL-terminated and the other pointers are optional.
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            null(),
            url.as_ptr(),
            null(),
            null(),
            1, // SW_SHOWNORMAL
        )
    } as isize;
    ensure!(
        result > 32,
        "Could not open external URL (Windows error {result})"
    );
    Ok(())
}

#[cfg(not(windows))]
pub fn open(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = Command::new("xdg-open");

    let mut child = command.arg(url).spawn().context("Could not open browser")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_external_url;

    #[test]
    fn accepts_and_normalizes_supported_urls() {
        for (input, expected) in [
            ("http://example.com", "http://example.com/"),
            (
                "  HTTPS://EXAMPLE.COM/a b?q=one&x=two#heading  ",
                "https://example.com/a%20b?q=one&x=two#heading",
            ),
            (
                "mailto:hello@example.com?subject=Hello%20world",
                "mailto:hello@example.com?subject=Hello%20world",
            ),
            (
                "mailto:first@example.com,second@example.com",
                "mailto:first@example.com,second@example.com",
            ),
        ] {
            assert_eq!(validate_external_url(input).unwrap(), expected, "{input}");
        }
    }

    #[test]
    fn rejects_unsupported_schemes_and_missing_destinations() {
        for input in [
            "",
            "/relative",
            "//example.com",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/plain,hello",
            "vbscript:MsgBox(1)",
            "ftp://example.com",
            "custom:example",
            "http://",
            "https://",
            "https://?query",
            "mailto:",
            "mailto:?subject=Hello",
            "mailto:/hello@example.com",
            "mailto://example.com/recipient",
        ] {
            assert!(validate_external_url(input).is_err(), "{input:?}");
        }
    }

    #[test]
    fn rejects_every_ascii_control_character_before_parsing() {
        for byte in (0..=31).chain([127]) {
            let character = char::from(byte);
            for input in [
                format!("{character}https://example.com"),
                format!("https://exam{character}ple.com"),
                format!("mailto:hello@example.com{character}"),
            ] {
                assert!(validate_external_url(&input).is_err(), "{input:?}");
            }
        }
    }

    #[test]
    fn rejects_whitespace_and_controls_in_mail_recipients() {
        for input in [
            "mailto:hello world@example.com",
            "mailto:hello%20world@example.com",
            "mailto:hello%0d%0a@example.com",
            "mailto:hello%00@example.com",
            "mailto:hello\u{a0}world@example.com",
            "mailto:hello%C2%A0world@example.com",
            "mailto:hello@example.com?subject=Hello world",
        ] {
            assert!(validate_external_url(input).is_err(), "{input:?}");
        }
    }
}
