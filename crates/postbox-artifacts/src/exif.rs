//! Pure-Rust JPEG EXIF/APP1 GPS segment stripper.
//!
//! Walks JPEG marker segments starting at SOI (`0xFF 0xD8`), removes every APP1
//! (`0xFF 0xE1`) segment (EXIF, GPS IFDs, and XMP), and preserves JFIF/APP0,
//! quantization/Huffman tables, Start-of-Scan (`0xFF 0xDA`) entropy data, and EOI (`0xFF 0xD9`).

use thiserror::Error;

const MARKER_PREFIX: u8 = 0xFF;
const MARKER_SOI: u8 = 0xD8;
const MARKER_EOI: u8 = 0xD9;
const MARKER_SOS: u8 = 0xDA;
const MARKER_APP1: u8 = 0xE1;
const MARKER_TEM: u8 = 0x01;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ExifError {
    #[error("input is not a valid JPEG (missing SOI marker)")]
    NotJpeg,
    #[error("truncated JPEG segment")]
    Truncated,
    #[error("invalid JPEG segment length")]
    InvalidSegmentLength,
    #[error("missing JPEG EOI marker")]
    MissingEoi,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StripReport {
    pub bytes: Vec<u8>,
    pub stripped_segments: usize,
    pub stripped_bytes: usize,
}

fn is_standalone_marker(marker: u8) -> bool {
    marker == MARKER_TEM || (0xD0..=0xD7).contains(&marker)
}

fn read_segment_length(input: &[u8], pos: usize) -> Result<usize, ExifError> {
    if pos + 2 > input.len() {
        return Err(ExifError::Truncated);
    }
    let len = u16::from_be_bytes([input[pos], input[pos + 1]]) as usize;
    if len < 2 {
        return Err(ExifError::InvalidSegmentLength);
    }
    if pos + len > input.len() {
        return Err(ExifError::Truncated);
    }
    Ok(len)
}

fn scan_entropy_data(input: &[u8], mut pos: usize, out: &mut Vec<u8>) -> Result<usize, ExifError> {
    while pos < input.len() {
        let byte = input[pos];
        if byte != MARKER_PREFIX {
            out.push(byte);
            pos += 1;
            continue;
        }
        // Look ahead past any consecutive 0xFF fill bytes.
        let mut next = pos + 1;
        while next < input.len() && input[next] == MARKER_PREFIX {
            next += 1;
        }
        if next >= input.len() {
            return Err(ExifError::MissingEoi);
        }
        let code = input[next];
        if code == 0x00 || (0xD0..=0xD7).contains(&code) {
            // Byte-stuffed 0xFF or restart marker stays inside scan data.
            out.extend_from_slice(&input[pos..=next]);
            pos = next + 1;
        } else {
            // Real marker begins at `next - 1`.
            return Ok(next - 1);
        }
    }
    Err(ExifError::MissingEoi)
}

/// Strip all APP1/EXIF/GPS segments from a JPEG byte slice, returning a report.
pub fn strip_jpeg_exif_with_report(input: &[u8]) -> Result<StripReport, ExifError> {
    if input.len() < 2 || input[0] != MARKER_PREFIX || input[1] != MARKER_SOI {
        return Err(ExifError::NotJpeg);
    }

    let mut out = Vec::with_capacity(input.len());
    out.extend_from_slice(&[MARKER_PREFIX, MARKER_SOI]);
    let mut pos = 2usize;
    let mut stripped_segments = 0usize;
    let mut stripped_bytes = 0usize;

    while pos < input.len() {
        if input[pos] != MARKER_PREFIX {
            return Err(ExifError::NotJpeg);
        }
        while pos < input.len() && input[pos] == MARKER_PREFIX {
            pos += 1;
        }
        if pos >= input.len() {
            return Err(ExifError::MissingEoi);
        }
        let marker = input[pos];
        pos += 1;

        if marker == MARKER_EOI {
            out.extend_from_slice(&[MARKER_PREFIX, MARKER_EOI]);
            return Ok(StripReport {
                bytes: out,
                stripped_segments,
                stripped_bytes,
            });
        }
        if is_standalone_marker(marker) {
            out.extend_from_slice(&[MARKER_PREFIX, marker]);
            continue;
        }

        let seg_len = read_segment_length(input, pos)?;
        let seg_end = pos + seg_len;
        if marker == MARKER_APP1 {
            stripped_segments += 1;
            stripped_bytes += 2 + seg_len;
            pos = seg_end;
        } else if marker == MARKER_SOS {
            out.extend_from_slice(&[MARKER_PREFIX, marker]);
            out.extend_from_slice(&input[pos..seg_end]);
            pos = scan_entropy_data(input, seg_end, &mut out)?;
        } else {
            out.extend_from_slice(&[MARKER_PREFIX, marker]);
            out.extend_from_slice(&input[pos..seg_end]);
            pos = seg_end;
        }
    }

    Err(ExifError::MissingEoi)
}

/// Strip all APP1/EXIF/GPS segments from a JPEG byte slice.
pub fn strip_jpeg_exif(input: &[u8]) -> Result<Vec<u8>, ExifError> {
    Ok(strip_jpeg_exif_with_report(input)?.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_crafted_jpeg_with_exif() -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&[0xFF, 0xD8]);
        let app0_payload = b"JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00";
        buf.extend_from_slice(&[0xFF, 0xE0]);
        buf.extend_from_slice(&((app0_payload.len() + 2) as u16).to_be_bytes());
        buf.extend_from_slice(app0_payload);

        let app1_payload = b"Exif\0\0MM\x00\x2AGPS_LAT_37.7749_LON_-122.4194";
        buf.extend_from_slice(&[0xFF, 0xE1]);
        buf.extend_from_slice(&((app1_payload.len() + 2) as u16).to_be_bytes());
        buf.extend_from_slice(app1_payload);

        let xmp_payload = b"http://ns.adobe.com/xap/1.0/\0<xmp>camera</xmp>";
        buf.extend_from_slice(&[0xFF, 0xE1]);
        buf.extend_from_slice(&((xmp_payload.len() + 2) as u16).to_be_bytes());
        buf.extend_from_slice(xmp_payload);

        let sos_header = [0x01, 0x01, 0x00, 0x00, 0x3F, 0x00];
        buf.extend_from_slice(&[0xFF, 0xDA]);
        buf.extend_from_slice(&((sos_header.len() + 2) as u16).to_be_bytes());
        buf.extend_from_slice(&sos_header);
        buf.extend_from_slice(&[0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56, 0x78]);
        buf.extend_from_slice(&[0xFF, 0xD9]);
        buf
    }

    #[test]
    fn strips_app1_exif_and_preserves_soi_app0_sos_eoi() {
        let jpeg = build_crafted_jpeg_with_exif();
        let report = strip_jpeg_exif_with_report(&jpeg).unwrap();
        assert_eq!(report.stripped_segments, 2);
        assert!(report.stripped_bytes > 0);
        assert_eq!(&report.bytes[0..2], &[0xFF, 0xD8]);
        assert_eq!(&report.bytes[report.bytes.len() - 2..], &[0xFF, 0xD9]);
        assert!(report.bytes.windows(4).any(|w| w == b"JFIF"));
        assert!(!report.bytes.windows(4).any(|w| w == b"Exif"));
        assert!(!report.bytes.windows(3).any(|w| w == b"GPS"));
        assert!(!report.bytes.windows(3).any(|w| w == b"xmp"));
        assert!(report
            .bytes
            .windows(8)
            .any(|w| w == [0x12, 0xFF, 0x00, 0x34, 0xFF, 0xD0, 0x56, 0x78]));
    }

    #[test]
    fn rejects_non_jpeg_and_truncated_inputs_without_panicking() {
        assert_eq!(strip_jpeg_exif(b"not a jpeg"), Err(ExifError::NotJpeg));
        assert_eq!(strip_jpeg_exif(&[0xFF, 0xD8]), Err(ExifError::MissingEoi));
        assert_eq!(
            strip_jpeg_exif(&[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10, 0x01]),
            Err(ExifError::Truncated)
        );
        assert_eq!(
            strip_jpeg_exif(&[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x01]),
            Err(ExifError::InvalidSegmentLength)
        );
    }

    #[test]
    fn deterministic_fuzz_never_panics_on_truncated_prefixes() {
        let valid = build_crafted_jpeg_with_exif();
        for len in 0..valid.len() {
            let _ = strip_jpeg_exif(&valid[..len]);
        }
    }
}
