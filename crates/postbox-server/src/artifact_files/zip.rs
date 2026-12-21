//! ZIP archive without compression, planned first and then streamed. The blob index has
//! the CRC of each file, so the plan knows every header and the exact length.

use std::path::PathBuf;

const LOCAL_HEADER_BYTES: u64 = 30;
const U16_LIMIT: usize = 0xFFFF;
const U32_LIMIT: u64 = 0xFFFF_FFFF;
/// The file names are UTF-8.
const FLAG_UTF8: u16 = 0x0800;
/// 1980-01-01, the first date that the format can hold.
const DOS_DATE: u16 = 0x0021;
const VERSION_ZIP64: u16 = 45;
const MADE_BY_UNIX: u16 = 3 << 8 | VERSION_ZIP64;
const REGULAR_FILE_0644: u32 = 0o100_644 << 16;

/// Content of one archive entry.
#[derive(Debug, Clone)]
pub enum Source {
    Bytes(Vec<u8>),
    File(PathBuf),
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub size: u64,
    pub crc32: u32,
    pub source: Source,
}

/// Piece of the archive, in order.
#[derive(Debug)]
pub enum Segment {
    Bytes(Vec<u8>),
    File { path: PathBuf, size: u64 },
}

struct Writer(Vec<u8>);

impl Writer {
    fn u16(&mut self, value: u16) -> &mut Self {
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }
    fn u32(&mut self, value: u32) -> &mut Self {
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }
    fn u64(&mut self, value: u64) -> &mut Self {
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }
    fn raw(&mut self, value: &[u8]) -> &mut Self {
        self.0.extend_from_slice(value);
        self
    }
}

/// The 32-bit field, or its "see the ZIP64 record" value.
fn field32(value: u64) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn needs_zip64(value: u64) -> bool {
    value >= U32_LIMIT
}

fn zip64_extra(values: &[u64]) -> Vec<u8> {
    if values.is_empty() {
        return Vec::new();
    }
    let mut out = Writer(Vec::new());
    out.u16(1).u16((values.len() * 8) as u16);
    for value in values {
        out.u64(*value);
    }
    out.0
}

fn local_header(entry: &Entry) -> Vec<u8> {
    let sizes = if needs_zip64(entry.size) { vec![entry.size, entry.size] } else { Vec::new() };
    let extra = zip64_extra(&sizes);
    let mut out = Writer(Vec::new());
    out.u32(0x0403_4b50).u16(VERSION_ZIP64).u16(FLAG_UTF8).u16(0).u16(0).u16(DOS_DATE);
    out.u32(entry.crc32).u32(field32(entry.size)).u32(field32(entry.size));
    out.u16(entry.name.len() as u16).u16(extra.len() as u16);
    out.raw(entry.name.as_bytes()).raw(&extra);
    out.0
}

fn central_header(entry: &Entry, offset: u64) -> Vec<u8> {
    let mut wide = Vec::new();
    if needs_zip64(entry.size) {
        wide.extend([entry.size, entry.size]);
    }
    if needs_zip64(offset) {
        wide.push(offset);
    }
    let extra = zip64_extra(&wide);
    let mut out = Writer(Vec::new());
    out.u32(0x0201_4b50).u16(MADE_BY_UNIX).u16(VERSION_ZIP64).u16(FLAG_UTF8);
    out.u16(0).u16(0).u16(DOS_DATE).u32(entry.crc32);
    out.u32(field32(entry.size)).u32(field32(entry.size));
    out.u16(entry.name.len() as u16).u16(extra.len() as u16).u16(0).u16(0).u16(0);
    out.u32(REGULAR_FILE_0644).u32(field32(offset));
    out.raw(entry.name.as_bytes()).raw(&extra);
    out.0
}

fn end_records(count: usize, directory_offset: u64, directory_size: u64) -> Vec<u8> {
    let mut out = Writer(Vec::new());
    let end = directory_offset + directory_size;
    if count >= U16_LIMIT || needs_zip64(directory_offset) || needs_zip64(directory_size) {
        out.u32(0x0606_4b50).u64(44).u16(MADE_BY_UNIX).u16(VERSION_ZIP64).u32(0).u32(0);
        out.u64(count as u64).u64(count as u64).u64(directory_size).u64(directory_offset);
        out.u32(0x0706_4b50).u32(0).u64(end).u32(1);
    }
    let short = u16::try_from(count).unwrap_or(u16::MAX);
    out.u32(0x0605_4b50).u16(0).u16(0).u16(short).u16(short);
    out.u32(field32(directory_size)).u32(field32(directory_offset)).u16(0);
    out.0
}

/// All segments of the archive and its exact length.
pub fn plan(entries: Vec<Entry>) -> (Vec<Segment>, u64) {
    let mut segments = Vec::with_capacity(entries.len() * 2 + 1);
    let mut directory = Vec::new();
    let mut offset = 0u64;
    let count = entries.len();
    for entry in entries {
        debug_assert!(entry.name.len() <= U16_LIMIT);
        directory.extend(central_header(&entry, offset));
        let header = local_header(&entry);
        debug_assert!(header.len() as u64 >= LOCAL_HEADER_BYTES);
        offset += header.len() as u64 + entry.size;
        segments.push(Segment::Bytes(header));
        segments.push(match entry.source {
            Source::Bytes(bytes) => Segment::Bytes(bytes),
            Source::File(path) => Segment::File { path, size: entry.size },
        });
    }
    let end = end_records(count, offset, directory.len() as u64);
    let total = offset + directory.len() as u64 + end.len() as u64;
    directory.extend(end);
    segments.push(Segment::Bytes(directory));
    (segments, total)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};
    use std::process::Command;

    fn write_archive(path: &std::path::Path, entries: Vec<Entry>) -> u64 {
        let (segments, total) = plan(entries);
        let mut out = std::fs::File::create(path).unwrap();
        for segment in segments {
            match segment {
                Segment::Bytes(bytes) => out.write_all(&bytes).unwrap(),
                // A sparse hole stands for a large file of zeros.
                Segment::File { size, .. } => {
                    out.seek(SeekFrom::Current(size as i64)).unwrap();
                }
            }
        }
        assert_eq!(out.stream_position().unwrap(), total);
        total
    }

    /// CRC of `len` zero bytes, combined from blocks so that a debug build stays fast.
    fn zeros_crc(len: u64) -> u32 {
        const BLOCK: u64 = 1 << 20;
        let mut block = crc32fast::Hasher::new();
        block.update(&vec![0u8; BLOCK as usize]);
        let mut all = crc32fast::Hasher::new();
        for _ in 0..len / BLOCK {
            all.combine(&block);
        }
        all.update(&vec![0u8; (len % BLOCK) as usize]);
        all.finalize()
    }

    #[test]
    fn unzip_accepts_zip64_sizes_and_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.zip");
        let big = U32_LIMIT + 7;
        write_archive(&path, vec![
            Entry { name: "big.bin".into(), size: big, crc32: zeros_crc(big), source: Source::File("x".into()) },
            Entry { name: "after ü.txt".into(), size: 2, crc32: crc32fast::hash(b"ok"), source: Source::Bytes(b"ok".to_vec()) },
        ]);
        let list = Command::new("zipinfo").arg(&path).output().unwrap();
        let text = String::from_utf8_lossy(&list.stdout);
        assert!(list.status.success(), "{text}");
        assert!(text.contains(&big.to_string()), "{text}");
        let small = Command::new("unzip").args(["-p"]).arg(&path).arg("after*").output().unwrap();
        assert_eq!(small.stdout, b"ok", "{}", String::from_utf8_lossy(&small.stderr));
    }
}
