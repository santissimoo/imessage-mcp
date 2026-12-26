// Ported from imsg (https://github.com/steipete/imsg), Sources/IMsgCore/TypedStreamParser.swift.
// Copyright (c) 2026 Peter Steinberger. MIT License.

const SIGNATURE_START: usize = 2;
const SIGNATURE_END: usize = 13;
const STRING_MARKER: [u8; 2] = [0x01, 0x2b];

/// Extracts the message body from `message.attributedBody`, the NSAttributedString archive
/// Messages stores when the `text` column is null.
pub fn parse_attributed_body(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.starts_with(&[0xff, 0xfe]) {
        let units: Vec<u16> = bytes[2..].as_chunks::<2>().0.iter().copied().map(u16::from_le_bytes).collect();
        return String::from_utf16(&units).unwrap_or_default();
    }
    if !bytes.starts_with(&[4, 11]) {
        return String::from_utf8_lossy(bytes).trim_start_matches(char::is_control).to_string();
    }
    if bytes.len() < SIGNATURE_END {
        return String::new();
    }
    let signature = &bytes[SIGNATURE_START..SIGNATURE_END];
    let little_endian = signature == b"streamtyped";
    if !little_endian && signature != b"typedstream" {
        return String::new();
    }
    // The first NSString is the message body. Length framing keeps embedded marker bytes
    // inside the UTF-8 and stops before later attribute values.
    (SIGNATURE_END..bytes.len().saturating_sub(1))
        .find(|&index| bytes[index..index + 2] == STRING_MARKER)
        .and_then(|index| decode_string(bytes, index + 2, little_endian))
        .unwrap_or_default()
}

fn decode_string(bytes: &[u8], index: usize, little_endian: bool) -> Option<String> {
    let head = *bytes.get(index)?;
    let mut body_start = index + 1;
    let length = match head {
        0x81 | 0x82 => {
            let width = if head == 0x81 { 2 } else { 4 };
            let raw = bytes.get(body_start..body_start + width)?;
            body_start += width;
            raw.iter().enumerate().fold(0usize, |length, (offset, byte)| {
                let shift = if little_endian { offset } else { width - 1 - offset } * 8;
                length | (*byte as usize) << shift
            })
        }
        0x80..=0x91 => return None,
        short => short as usize,
    };
    let body = bytes.get(body_start..body_start.checked_add(length)?)?;
    String::from_utf8(body.to_vec()).ok()
}

#[cfg(test)]
pub fn archive_for_test(text: &str) -> Vec<u8> {
    let mut archive = vec![4, 11];
    archive.extend_from_slice(b"streamtyped");
    archive.extend_from_slice(&[0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]);
    archive.extend_from_slice(b"NSString");
    archive.extend_from_slice(&[0x01, 0x94, 0x84]);
    archive.extend_from_slice(&STRING_MARKER);
    if text.len() < 0x80 {
        archive.push(text.len() as u8);
    } else {
        archive.push(0x81);
        archive.extend_from_slice(&(text.len() as u16).to_le_bytes());
    }
    archive.extend_from_slice(text.as_bytes());
    archive.extend_from_slice(&[0x86, 0x84, 0x02, 0x69, 0x49, 0x01]);
    archive
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_short_body() {
        assert_eq!(parse_attributed_body(&archive_for_test("see you at 6")), "see you at 6");
    }

    #[test]
    fn decodes_body_longer_than_one_length_byte() {
        let long_text = "lorem ipsum ".repeat(40);
        assert_eq!(parse_attributed_body(&archive_for_test(&long_text)), long_text);
    }

    #[test]
    fn decodes_multibyte_utf8() {
        assert_eq!(parse_attributed_body(&archive_for_test("café ☕ ok")), "café ☕ ok");
    }

    #[test]
    fn truncated_archive_yields_empty_text() {
        let archive = archive_for_test("hello there");
        assert_eq!(parse_attributed_body(&archive[..archive.len() - 12]), "");
    }

    #[test]
    fn plain_bytes_pass_through_without_leading_control_characters() {
        assert_eq!(parse_attributed_body(b"\x01\x02plain"), "plain");
    }
}
