//! 业务模块提供安全的文本和参数，桌面输出端统一添加时间、级别并限制整行长度。

#[doc(hidden)]
pub use log;

/// 使用静态模块名和格式串，关闭相应级别时跳过参数求值。
#[macro_export]
macro_rules! log_line {
    ($level:ident, $module:literal, $fmt:literal $(, $arg:expr)* $(,)?) => {
        $crate::log::log!(target: "fluxterm", $crate::log::Level::$level,
            "[{}] {}", $module, format_args!($fmt $(, $arg)*))
    };
}

/// 包含时间与级别在内的整行上限。
pub const MAX_RECORD_BYTES: usize = 4096;

/// 清除控制字符并在完整字符边界截断，避免伪造新行或注入终端控制序列。
pub fn format_line(timestamp: &str, level: log::Level, target: &str, message: &str) -> String {
    let module = match target.split("::").next() {
        Some("fluxterm" | "webview") if message.starts_with('[') => "",
        Some("webview") => "[ui] ",
        _ => "[runtime] ",
    };
    let mut line = format!("{timestamp} {:<5} {module}", level.as_str());
    for ch in message.chars() {
        let ch = if ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}') {
            ' '
        } else {
            ch
        };
        if line.len() + ch.len_utf8() > MAX_RECORD_BYTES {
            while line.len() + '…'.len_utf8() > MAX_RECORD_BYTES {
                line.pop();
            }
            line.push('…');
            break;
        }
        line.push(ch);
    }
    line
}

/// 仅接受单独的主机名或 IP，拒绝包含用户名、路径或查询参数的地址。
pub fn host(value: &str) -> &str {
    let value = value.trim();
    if !value.is_empty()
        && value.len() <= 255
        && (value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_'))
            || value.parse::<std::net::Ipv6Addr>().is_ok())
    {
        value
    } else {
        "<hidden>"
    }
}

/// IPv6 地址加方括号，防止端口与地址混淆。
pub fn endpoint(value: &str, port: u16) -> String {
    let name = host(
        value
            .strip_prefix('[')
            .and_then(|v| v.strip_suffix(']'))
            .unwrap_or(value),
    );
    if name.contains(':') {
        format!("[{name}]:{port}")
    } else {
        format!("{name}:{port}")
    }
}

/// 只返回已知错误类别，永不拼接异常中的路径、命令或远端响应。
pub fn cause(raw: &str) -> &'static str {
    let text = raw.to_ascii_lowercase();
    for (pattern, label) in [
        ("permission denied", ": Permission denied"),
        ("access is denied", ": Permission denied"),
        ("connection refused", ": Connection refused"),
        ("connection reset", ": Connection reset"),
        ("timed out", ": Timed out"),
        ("timeout", ": Timed out"),
        ("address already in use", ": Address already in use"),
        ("no such file", ": File or directory not found"),
        ("no space left", ": Disk full"),
        ("disk full", ": Disk full"),
        ("broken pipe", ": Broken pipe"),
        ("network is unreachable", ": Network unreachable"),
    ] {
        if text.contains(pattern) {
            return label;
        }
    }
    ""
}

/// 省去小数部分的无效零。
fn decimal(value: f64) -> String {
    format!("{value:.2}")
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_owned()
}

/// 短操作显示毫秒，长会话显示可直接阅读的时分秒。
pub fn duration(value: std::time::Duration) -> String {
    match value.as_secs() {
        0 if !value.is_zero() && value.as_millis() == 0 => "<1ms".into(),
        0 => format!("{}ms", value.as_millis()),
        1..60 => format!("{}s", decimal(value.as_secs_f64())),
        secs @ 60..3600 => format!("{}m{:02}s", secs / 60, secs % 60),
        secs => format!("{}h{:02}m{:02}s", secs / 3600, secs / 60 % 60, secs % 60),
    }
}

/// 按 IEC 单位显示实际字节数。
pub fn size(bytes: u64) -> String {
    let mut value = bytes as f64;
    let mut unit = "B";
    for next in ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] {
        if value < 1024.0 {
            break;
        }
        value /= 1024.0;
        unit = next;
    }
    format!("{}{unit}", decimal(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn formats_units() {
        for (ms, expected) in [
            (145, "145ms"),
            (1250, "1.25s"),
            (3200, "3.2s"),
            (65000, "1m05s"),
            (10509320, "2h55m09s"),
        ] {
            assert_eq!(duration(Duration::from_millis(ms)), expected);
        }
        assert_eq!(size(512), "512B");
        assert_eq!(size(128 << 20), "128MiB");
        assert_eq!(size(3 << 29), "1.5GiB");
    }

    #[test]
    fn protects_dynamic_values() {
        for value in [
            "user:pass@host",
            "host/path",
            "host?token=secret",
            "host\nWARN",
        ] {
            assert_eq!(host(value), "<hidden>");
        }
        assert_eq!(endpoint("::1", 22), "[::1]:22");
        assert_eq!(endpoint("example.org", 22), "example.org:22");
    }

    #[test]
    fn only_known_causes_are_disclosed() {
        assert_eq!(
            cause("Permission denied: /private/key"),
            ": Permission denied"
        );
        assert_eq!(cause("token=private"), "");
    }

    #[test]
    fn formats_both_sources_and_bounds_utf8() {
        for target in ["fluxterm", "webview::hook"] {
            let line = format_line(
                "2026-12-12 11:07:57",
                log::Level::Info,
                target,
                "[app] Hello\r\nworld",
            );
            assert_eq!(line, "2026-12-12 11:07:57 INFO  [app] Hello  world");
        }
        let line = format_line("time", log::Level::Error, "fluxterm", &"测".repeat(2000));
        assert!(line.len() <= MAX_RECORD_BYTES && line.ends_with('…'));
    }
}
