//! Read only the live Word body and slides referenced by the current PowerPoint
//! document. Never scrape printable bytes from free sectors, embedded OLE objects,
//! revision streams, comments or macros. See MS-DOC PlcPcd and MS-PPT §2.1.
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};

pub(super) fn extract(bytes: &[u8], slides: bool) -> Option<String> {
    let mut file = cfb::CompoundFile::open(Cursor::new(bytes)).ok()?;
    let mut read = |name: &str| {
        let mut out = Vec::new();
        let mut stream = file.open_stream(name).ok()?;
        if stream.len() > bytes.len() as u64 {
            return None;
        }
        stream.read_to_end(&mut out).ok()?;
        Some(out)
    };
    if slides {
        let user = read("/Current User")?;
        if u32_at(&user, 12)? != 0xe391c05f {
            return None;
        } // encrypted or invalid
        presentation(&read("/PowerPoint Document")?, u32_at(&user, 16)?)
    } else {
        let word = read("/WordDocument")?;
        let name = if u16_at(&word, 10)? & 0x200 != 0 {
            "/1Table"
        } else {
            "/0Table"
        };
        word_body(&word, &read(name)?)
    }
}

fn u16_at(b: &[u8], n: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(n..n + 2)?.try_into().ok()?))
}
fn u32_at(b: &[u8], n: usize) -> Option<usize> {
    Some(u32::from_le_bytes(b.get(n..n + 4)?.try_into().ok()?) as usize)
}
fn decode(b: &[u8], narrow: bool) -> Option<String> {
    if narrow {
        return Some(b.iter().copied().map(char::from).collect());
    }
    if b.len() % 2 != 0 {
        return None;
    }
    Some(String::from_utf16_lossy(
        &b.chunks_exact(2)
            .map(|v| u16::from_le_bytes([v[0], v[1]]))
            .collect::<Vec<_>>(),
    ))
}

fn word_body(word: &[u8], table: &[u8]) -> Option<String> {
    if u16_at(word, 0)? != 0xa5ec || u16_at(word, 2)? < 0xc1 || u16_at(word, 10)? & 0x8100 != 0 {
        return None;
    }
    let chars = u32_at(word, 76)?; // FibRgLw97.ccpText, excludes supplementary stories
    let offset = u32_at(word, 418)?;
    let mut clx = table.get(offset..offset.checked_add(u32_at(word, 422)?)?)?;
    while clx.first() == Some(&1) {
        clx = clx.get(3 + usize::from(u16_at(clx, 1)?)..)?;
    }
    if clx.first() != Some(&2) || chars > 2_000_000 {
        return None;
    }
    let size = u32_at(clx, 1)?;
    let plc = clx.get(5..5 + size)?;
    if size % 12 != 4 || u32_at(plc, 0)? != 0 {
        return None;
    }
    let count = size / 12;
    let mut text = String::new();
    for i in 0..count {
        let start = u32_at(plc, i * 4)?;
        let end = u32_at(plc, i * 4 + 4)?.min(chars);
        if start >= end {
            return None;
        }
        let fc = u32_at(plc, (count + 1) * 4 + i * 8 + 2)?;
        let narrow = fc & 0x40000000 != 0;
        let pos = if narrow { (fc & 0x3fffffff) / 2 } else { fc };
        let len = (end - start) * if narrow { 1 } else { 2 };
        text.push_str(&decode(word.get(pos..pos.checked_add(len)?)?, narrow)?);
        if end == chars {
            let mut fields = vec![];
            let mut out = String::new();
            for c in text.chars() {
                match c {
                    '\x13' => fields.push(false),
                    '\x14' => *fields.last_mut()? = true,
                    '\x15' => {
                        fields.pop()?;
                    }
                    _ if fields.len() > 32 => return None,
                    _ if fields.contains(&false) => (),
                    '\r' | '\x0b' | '\x0c' => out.push('\n'),
                    '\x07' | '\t' => out.push('\t'),
                    _ if !c.is_control() => out.push(c),
                    _ => (),
                }
            }
            return fields.is_empty().then_some(out);
        }
    }
    None
}

struct Record<'a> {
    tag: u16,
    flags: u16,
    data: &'a [u8],
}
fn record(b: &[u8]) -> Option<Record<'_>> {
    Some(Record {
        flags: u16_at(b, 0)?,
        tag: u16_at(b, 2)?,
        data: b.get(8..8 + u32_at(b, 4)?)?,
    })
}
fn presentation(stream: &[u8], mut edit: usize) -> Option<String> {
    // Walk backwards through incremental saves. The newest offset wins.
    let mut ids = HashMap::new();
    let mut root = None;
    let mut visited = HashSet::new();
    let mut directory_bytes = 0;
    while edit != 0 {
        if !visited.insert(edit) || visited.len() > 4096 {
            return None;
        }
        let user = record(stream.get(edit..)?)?;
        if user.tag != 0xff5 {
            return None;
        }
        root.get_or_insert(u32_at(user.data, 16)?);
        let directory = record(stream.get(u32_at(user.data, 12)?..)?)?;
        if directory.tag != 0x1772 {
            return None;
        }
        directory_bytes += directory.data.len();
        if directory_bytes > stream.len() {
            return None;
        }
        let mut bytes = directory.data;
        while !bytes.is_empty() {
            let head = u32_at(bytes, 0)?;
            let n = head >> 20;
            for i in 0..n {
                ids.entry((head & 0xfffff) + i)
                    .or_insert(u32_at(bytes, 4 + i * 4)?);
            }
            bytes = bytes.get(4 + n * 4..)?;
            if ids.len() > 100_000 {
                return None;
            }
        }
        let prior = u32_at(user.data, 8)?;
        if prior >= edit {
            return None;
        }
        edit = prior;
    }
    let object = |id: usize| record(stream.get(*ids.get(&id)?..)?);
    let doc = object(root?)?;
    if doc.tag != 1000 {
        return None;
    }
    let mut content = doc.data;
    let mut output = String::new();
    let mut slide_offsets = HashSet::new();
    let mut total = 0;
    while !content.is_empty() {
        let r = record(content)?;
        content = content.get(8 + r.data.len()..)?;
        if r.tag != 4080 || r.flags >> 4 != 0 {
            continue;
        }
        let mut list = r.data;
        let mut in_slide = false;
        while !list.is_empty() {
            let s = record(list)?;
            list = list.get(8 + s.data.len()..)?;
            if s.tag == 1011 {
                let id = u32_at(s.data, 0)?;
                let slide = object(id)?;
                in_slide = true;
                total += slide.data.len();
                if slide.tag != 1006 || !slide_offsets.insert(ids[&id]) || total > stream.len() {
                    return None;
                }
                output.push_str(&format!("\n## Slide {}\n", slide_offsets.len()));
                slide_text(slide.data, 0, &mut output)?;
            } else if in_slide && (s.tag == 4000 || s.tag == 4008) {
                output.push_str(&decode(s.data, s.tag == 4008)?);
                output.push('\n');
            }
            if output.len() > 8 << 20 {
                return None;
            }
        }
    }
    Some(output.replace('\r', "\n"))
}
fn slide_text(mut data: &[u8], depth: usize, out: &mut String) -> Option<()> {
    if depth > 32 {
        return None;
    }
    while !data.is_empty() {
        let r = record(data)?;
        data = data.get(8 + r.data.len()..)?;
        match r.tag {
            4000 | 4008 => {
                out.push_str(&decode(r.data, r.tag == 4008)?);
                out.push('\n');
            }
            // PPDrawing, OfficeArt containers and client text boxes.
            1036 | 0xf00d | 0xf002..=0xf004 => slide_text(r.data, depth + 1, out)?,
            _ => (),
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(bytes: &mut [u8], at: usize, value: usize) {
        bytes[at..at + 4].copy_from_slice(&(value as u32).to_le_bytes());
    }

    #[test]
    fn word_uses_live_pieces_and_field_results_only() {
        let mut doc = vec![0; 512];
        put(&mut doc, 0, 0x00c1a5ec);
        let body = "场地\r\x13internal field code\x14green\x15";
        let n = body.encode_utf16().count();
        put(&mut doc, 76, n);
        doc.extend(
            (body.to_owned() + "private notes")
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        );
        let mut table = vec![0; 21];
        table[0] = 2;
        put(&mut table, 1, 16);
        put(&mut table, 9, n + 13);
        put(&mut table, 15, 512);
        put(&mut doc, 422, table.len());
        assert_eq!(word_body(&doc, &table).as_deref(), Some("场地\ngreen"));
        assert!(word_body(&doc, &table[..18]).is_none());
        doc[11] = 1;
        assert!(word_body(&doc, &table).is_none());
        doc[11] = 0;
        put(&mut table, 15, 0xffffffff);
        assert!(word_body(&doc, &table).is_none());
    }

    fn atom(tag: u16, data: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0; 8];
        bytes[2..4].copy_from_slice(&tag.to_le_bytes());
        put(&mut bytes, 4, data.len());
        bytes.extend(data);
        bytes
    }

    #[test]
    fn presentation_uses_current_slide_references_only() {
        let mut bytes = atom(1006, &atom(4008, b"deleted"));
        let slide = bytes.len();
        bytes.extend(atom(1006, &atom(1036, &atom(4008, b"current"))));
        let doc = bytes.len();
        let listing = atom(4080, &atom(1011, &2_u32.to_le_bytes()));
        bytes.extend(atom(1000, &listing));
        let directory = bytes.len();
        let mut ids = vec![0; 12];
        put(&mut ids, 0, 2 << 20 | 1);
        put(&mut ids, 4, doc);
        put(&mut ids, 8, slide);
        bytes.extend(atom(0x1772, &ids));
        let edit = bytes.len();
        let mut user = vec![0; 20];
        put(&mut user, 12, directory);
        put(&mut user, 16, 1);
        bytes.extend(atom(0xff5, &user));
        assert_eq!(
            presentation(&bytes, edit).as_deref(),
            Some("\n## Slide 1\ncurrent\n")
        );
        for n in 0..bytes.len() {
            assert!(presentation(&bytes[..n], edit).is_none());
        }
        put(&mut bytes, edit + 16, edit);
        assert!(presentation(&bytes, edit).is_none());
    }
}
