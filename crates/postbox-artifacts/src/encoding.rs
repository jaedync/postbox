//! How the bytes of a file become text for the secret scanner and the search.

/// Bytes at the start of a file that decide its encoding.
pub(crate) const TEXT_PROBE_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    Utf16Le,
    Utf16Be,
    /// Text in a legacy encoding with one byte for each letter, for example Latin-1.
    SingleByte,
    Binary,
}

/// Decide the encoding from the first bytes. A key file without an extension must
/// reach the scanner, so the name of a file does not decide.
pub fn detect(head: &[u8]) -> Encoding {
    let probe = &head[..head.len().min(TEXT_PROBE_BYTES)];
    match probe {
        [0xFF, 0xFE, ..] => return Encoding::Utf16Le,
        [0xFE, 0xFF, ..] => return Encoding::Utf16Be,
        _ => {}
    }
    if probe.contains(&0) {
        return utf16_without_mark(probe).unwrap_or(Encoding::Binary);
    }
    match std::str::from_utf8(probe) {
        Ok(_) => Encoding::Utf8,
        // The probe can end inside a character.
        Err(e) if e.error_len().is_none() => Encoding::Utf8,
        Err(_) if probe.iter().any(|b| is_control(char::from(*b))) => Encoding::Binary,
        Err(_) => Encoding::SingleByte,
    }
}

/// Latin letters in UTF-16 have a NUL in every second byte. One quarter is enough,
/// because other letters and signs have none.
fn utf16_without_mark(probe: &[u8]) -> Option<Encoding> {
    let pairs = probe.len() / 2;
    let nuls = |offset: usize| {
        probe
            .iter()
            .skip(offset)
            .step_by(2)
            .filter(|b| **b == 0)
            .count()
    };
    let (first, second) = (nuls(0), nuls(1));
    if second * 4 >= pairs && second > first * 4 {
        Some(Encoding::Utf16Le)
    } else if first * 4 >= pairs && first > second * 4 {
        Some(Encoding::Utf16Be)
    } else {
        None
    }
}

/// Text of UTF-16 data. The second value is false when the data is not text after all,
/// for example a table of small 16-bit numbers.
pub(crate) fn decode_utf16(bytes: &[u8], unit: fn([u8; 2]) -> u16) -> (String, bool) {
    let units = bytes.as_chunks().0.iter().copied().map(unit);
    let text: String = char::decode_utf16(units)
        .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
        .skip_while(|c| *c == '\u{feff}')
        .collect();
    let mut probe = text.chars().take(TEXT_PROBE_BYTES / 2);
    let clean = !probe.any(|c| is_control(c) || c == char::REPLACEMENT_CHARACTER);
    (text, clean)
}

fn is_control(c: char) -> bool {
    c.is_ascii_control() && !matches!(c, '\t' | '\n' | '\r' | '\x0c' | '\x1b')
}

/// The ASCII part of any data, with a space in place of each other byte. The token
/// rules match ASCII only, and pure ASCII keeps the regex engine on its fast path.
pub(crate) fn ascii_part(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| if b.is_ascii() { char::from(*b) } else { ' ' })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_text_encodings_and_binary_data() {
        let le: Vec<u8> = "caf\u{e9} \u{2014} ok"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let be: Vec<u8> = "caf\u{e9} \u{2014} ok"
            .encode_utf16()
            .flat_map(u16::to_be_bytes)
            .collect();
        for (bytes, expected) in [
            (b"-----BEGIN".as_slice(), Encoding::Utf8),
            (b"", Encoding::Utf8),
            (&"\u{e9}".as_bytes()[..1], Encoding::Utf8),
            (b"caf\xe9 au lait", Encoding::SingleByte),
            (&le, Encoding::Utf16Le),
            (&be, Encoding::Utf16Be),
            (b"\xff\xfea\0", Encoding::Utf16Le),
            (b"\xfe\xff\0a", Encoding::Utf16Be),
            (b"glTF\x02\0\0\0\x10\x27\0\0", Encoding::Binary),
            (b"\xff\xd8\xff\xe0\x01", Encoding::Binary),
        ] {
            assert_eq!(detect(bytes), expected, "{bytes:?}");
        }
    }

    #[test]
    fn small_numbers_are_not_utf16_text() {
        let table: Vec<u8> = (0..64u16).flat_map(u16::to_le_bytes).collect();
        assert_eq!(detect(&table), Encoding::Utf16Le);
        assert!(!decode_utf16(&table, u16::from_le_bytes).1);
        assert_eq!(
            decode_utf16(b"\xff\xfeh\0i\0!", u16::from_le_bytes),
            ("hi".to_string(), true)
        );
    }
}
