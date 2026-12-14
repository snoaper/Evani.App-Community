// A small read-only LevelDB reader, a byte-level port of src/main/levelDbCore.ts
// (that one reads text; Chromium's localStorage keeps UTF-16 too, so this
// keeps the bytes). It reads the log (*.log) and the tables (*.ldb, *.sst;
// Snappy or plain blocks) and keeps the newest value of each key; deleted keys
// are gone. It never writes and never takes the database's lock.

use std::collections::HashMap;
use std::path::Path;

pub struct Entry {
    pub key: Vec<u8>,
    /// None: deleted.
    pub value: Option<Vec<u8>>,
    pub seq: u64,
}

fn varint(b: &[u8], pos: &mut usize) -> Option<u64> {
    let mut out = 0u64;
    for shift in (0..70).step_by(7) {
        let c = *b.get(*pos)?;
        *pos += 1;
        out |= ((c & 0x7f) as u64) << shift;
        if c & 0x80 == 0 {
            return Some(out);
        }
    }
    None
}

fn u32le(b: &[u8], p: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(p..p + 4)?.try_into().ok()?))
}

fn u64le(b: &[u8], p: usize) -> Option<u64> {
    Some(u64::from_le_bytes(b.get(p..p + 8)?.try_into().ok()?))
}

pub fn snappy(src: &[u8]) -> Option<Vec<u8>> {
    let mut pos = 0;
    let len = varint(src, &mut pos)? as usize;
    if len > 64 << 20 {
        return None;
    }
    let mut out = Vec::with_capacity(len);
    while pos < src.len() {
        let tag = src[pos];
        pos += 1;
        match tag & 3 {
            0 => {
                let mut n = (tag >> 2) as usize;
                if n >= 60 {
                    let bytes = n - 59;
                    n = 0;
                    for i in 0..bytes {
                        n |= (*src.get(pos + i)? as usize) << (8 * i);
                    }
                    pos += bytes;
                }
                n += 1;
                out.extend_from_slice(src.get(pos..pos + n)?);
                pos += n;
            }
            kind => {
                let (n, off) = match kind {
                    1 => {
                        let o = (((tag >> 5) as usize) << 8) | *src.get(pos)? as usize;
                        pos += 1;
                        (((tag >> 2) & 7) as usize + 4, o)
                    }
                    2 => {
                        let o = u16::from_le_bytes(src.get(pos..pos + 2)?.try_into().ok()?) as usize;
                        pos += 2;
                        ((tag >> 2) as usize + 1, o)
                    }
                    _ => {
                        let o = u32le(src, pos)? as usize;
                        pos += 4;
                        ((tag >> 2) as usize + 1, o)
                    }
                };
                if off == 0 || off > out.len() {
                    return None;
                }
                for _ in 0..n {
                    out.push(out[out.len() - off]);
                }
            }
        }
        if out.len() > len {
            return None;
        }
    }
    (out.len() == len).then_some(out)
}

const BLOCK: usize = 32768;

pub fn read_log(buf: &[u8]) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut pos = 0;
    while pos + 7 <= buf.len() {
        let left = BLOCK - pos % BLOCK;
        if left < 7 {
            pos += left;
            continue;
        }
        let len = buf[pos + 4] as usize | (buf[pos + 5] as usize) << 8;
        let kind = buf[pos + 6];
        if kind == 0 || pos + 7 + len > buf.len() {
            pos += left;
            continue;
        }
        let data = &buf[pos + 7..pos + 7 + len];
        pos += 7 + len;
        match kind {
            1 => batch(data, &mut out),
            2 => pending = data.to_vec(),
            3 => pending.extend_from_slice(data),
            4 if !pending.is_empty() => {
                pending.extend_from_slice(data);
                batch(&std::mem::take(&mut pending), &mut out);
            }
            _ => {}
        }
    }
    out
}

fn batch(b: &[u8], out: &mut Vec<Entry>) {
    let (Some(seq), Some(count)) = (u64le(b, 0), u32le(b, 8)) else { return };
    let mut pos = 12;
    for i in 0..count as u64 {
        let Some(&tag) = b.get(pos) else { return };
        pos += 1;
        let Some(klen) = varint(b, &mut pos) else { return };
        let Some(key) = b.get(pos..pos + klen as usize) else { return };
        pos += klen as usize;
        match tag {
            1 => {
                let Some(vlen) = varint(b, &mut pos) else { return };
                let Some(v) = b.get(pos..pos + vlen as usize) else { return };
                pos += vlen as usize;
                out.push(Entry { key: key.to_vec(), value: Some(v.to_vec()), seq: seq + i });
            }
            0 => out.push(Entry { key: key.to_vec(), value: None, seq: seq + i }),
            _ => return,
        }
    }
}

fn block_at(buf: &[u8], offset: usize, size: usize) -> Option<Vec<u8>> {
    let raw = buf.get(offset..offset + size)?;
    match *buf.get(offset + size)? {
        0 => Some(raw.to_vec()),
        1 => snappy(raw),
        _ => None,
    }
}

fn block_entries(block: &[u8]) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut out = Vec::new();
    let Some(restarts) = block.len().checked_sub(4).and_then(|p| u32le(block, p)) else { return out };
    let Some(end) = block.len().checked_sub(4 + restarts as usize * 4) else { return out };
    let mut pos = 0;
    let mut last: Vec<u8> = Vec::new();
    while pos < end {
        let (Some(shared), Some(unshared), Some(vlen)) = (varint(block, &mut pos), varint(block, &mut pos), varint(block, &mut pos)) else { break };
        let (Some(head), Some(tail)) = (last.get(..shared as usize), block.get(pos..pos + unshared as usize)) else { break };
        let mut key = head.to_vec();
        key.extend_from_slice(tail);
        pos += unshared as usize;
        let Some(v) = block.get(pos..pos + vlen as usize) else { break };
        pos += vlen as usize;
        out.push((key.clone(), v.to_vec()));
        last = key;
    }
    out
}

const TABLE_MAGIC: [u8; 8] = [0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb];

pub fn read_table(buf: &[u8]) -> Vec<Entry> {
    let mut out = Vec::new();
    if buf.len() < 48 || buf[buf.len() - 8..] != TABLE_MAGIC {
        return out;
    }
    let footer = &buf[buf.len() - 48..];
    let mut pos = 0;
    let (Some(_), Some(_), Some(io), Some(is)) = (varint(footer, &mut pos), varint(footer, &mut pos), varint(footer, &mut pos), varint(footer, &mut pos)) else { return out };
    let Some(index) = block_at(buf, io as usize, is as usize) else { return out };
    for (_, handle) in block_entries(&index) {
        let mut p = 0;
        let (Some(off), Some(size)) = (varint(&handle, &mut p), varint(&handle, &mut p)) else { continue };
        let Some(block) = block_at(buf, off as usize, size as usize) else { continue };
        for (key, value) in block_entries(&block) {
            if key.len() < 8 {
                continue;
            }
            let tail = u64le(&key, key.len() - 8).unwrap_or(0);
            let kind = key[key.len() - 8];
            out.push(Entry { key: key[..key.len() - 8].to_vec(), value: (kind == 1).then_some(value), seq: tail >> 8 });
        }
    }
    out
}

/// Every key's newest value in a LevelDB folder (deleted keys left out).
pub fn read_dir(dir: &Path) -> std::io::Result<HashMap<Vec<u8>, Vec<u8>>> {
    let mut all = Vec::new();
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "log" | "ldb" | "sst") {
            continue;
        }
        let Ok(buf) = std::fs::read(&p) else { continue };
        all.extend(if ext == "log" { read_log(&buf) } else { read_table(&buf) });
    }
    let mut newest: HashMap<Vec<u8>, (u64, Option<Vec<u8>>)> = HashMap::new();
    for e in all {
        match newest.get(&e.key) {
            Some((s, _)) if *s > e.seq => {}
            _ => {
                newest.insert(e.key, (e.seq, e.value));
            }
        }
    }
    Ok(newest.into_iter().filter_map(|(k, (_, v))| v.map(|v| (k, v))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(key: &[u8], value: Option<&[u8]>, seq: u64) -> Vec<u8> {
        let mut b = seq.to_le_bytes().to_vec();
        b.extend(1u32.to_le_bytes());
        b.push(value.is_some() as u8);
        b.push(key.len() as u8);
        b.extend(key);
        if let Some(v) = value {
            b.push(v.len() as u8);
            b.extend(v);
        }
        b
    }

    fn record(data: &[u8]) -> Vec<u8> {
        let mut r = vec![0, 0, 0, 0, data.len() as u8, (data.len() >> 8) as u8, 1];
        r.extend(data);
        r
    }

    #[test]
    fn the_log_keeps_the_newest_and_drops_deleted() {
        let mut log = record(&put(b"a", Some(b"1"), 1));
        log.extend(record(&put(b"a", Some(b"\x00\xff2"), 2)));
        log.extend(record(&put(b"b", Some(b"x"), 3)));
        log.extend(record(&put(b"b", None, 4)));
        let d = std::env::temp_dir().join(format!("evani-ldb-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("000003.log"), &log).unwrap();
        let m = read_dir(&d).unwrap();
        assert_eq!(m.get(&b"a"[..]).unwrap(), b"\x00\xff2");
        assert!(!m.contains_key(&b"b"[..]));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn snappy_literals_and_copies() {
        // "abcabcabc": literal "abc", then a copy of 6 at offset 3.
        let src = [9u8, 2 << 2, b'a', b'b', b'c', 0b0000_1001, 3];
        assert_eq!(snappy(&src).unwrap(), b"abcabcabc");
        assert!(snappy(&[5u8, 0, b'a']).is_none());
    }
}
