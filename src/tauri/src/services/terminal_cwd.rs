use crate::models::TerminalSourceKind;
use regex::Regex;
use std::sync::OnceLock;

pub fn resolve_terminal_source_kind(server_id: &str) -> TerminalSourceKind {
    if server_id.starts_with("adb:") {
        TerminalSourceKind::Adb
    } else if server_id.starts_with("builtin:wsl:") {
        TerminalSourceKind::Wsl
    } else if server_id.starts_with("builtin:") {
        TerminalSourceKind::Local
    } else {
        TerminalSourceKind::Ssh
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn extract_cwd_from_terminal_output(chunk: &str) -> Option<String> {
    if !chunk.contains("\x1b]") {
        return None;
    }
    static OSC_RE: OnceLock<Regex> = OnceLock::new();
    let re = OSC_RE.get_or_init(|| {
        Regex::new(r"\x1b\](?:7;file://[^/\x07\x1b]*([^\x07\x1b]+)|9;9;([^\x07\x1b]+))(?:\x07|\x1b\\)")
            .unwrap()
    });

    let mut latest: Option<String> = None;
    for caps in re.captures_iter(chunk) {
        if let Some(m) = caps.get(1) {
            let mut decoded = percent_decode(m.as_str());
            if decoded.len() >= 3
                && decoded.as_bytes()[0] == b'/'
                && decoded.as_bytes()[1].is_ascii_alphabetic()
                && decoded.as_bytes()[2] == b':'
            {
                decoded = decoded[1..].replace('/', "\\");
            }
            let trimmed = decoded.trim();
            if !trimmed.is_empty() {
                latest = Some(trimmed.to_string());
            }
        } else if let Some(m) = caps.get(2) {
            let trimmed = m.as_str().trim();
            if !trimmed.is_empty() {
                latest = Some(trimmed.to_string());
            }
        }
    }
    latest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_osc7_and_osc9_cwd() {
        assert_eq!(
            extract_cwd_from_terminal_output("\x1b]7;file://host/home/dev/my%20app\x07").as_deref(),
            Some("/home/dev/my app")
        );
        assert_eq!(
            extract_cwd_from_terminal_output("\x1b]9;9;C:\\Users\\Dev\\Proj\x1b\\").as_deref(),
            Some("C:\\Users\\Dev\\Proj")
        );
    }
}
