//! The text of Word and PowerPoint files. Claude can't open them, so a pack
//! gets their text as a `.txt` beside the copy.
//!
//! Both are zip files of XML. Only the document itself, or the slides in the
//! order they are shown, is read. The files come from anywhere, so what one
//! may unpack to is limited; quick-xml never expands a file's own entities.

use std::collections::HashMap;
use std::io::{Read, Seek};

use quick_xml::events::Event;
use quick_xml::Reader;
use zip::ZipArchive;

/// What all parts of one file may unpack to together. Their XML is usually a
/// few hundred KB; pictures are never unpacked.
const MAX_UNPACKED: u64 = 64 * 1024 * 1024;

// The errors go after the file's name: "Notes.docx can't be opened…".
const DAMAGED: &str = "can't be opened. It may be damaged or have a password.";
const TOO_BIG: &str = "has too much in it to read. Save it as a PDF instead.";
const NO_TEXT: &str = "has no text in it, perhaps only pictures. Save it as a PDF instead.";

#[derive(Debug, PartialEq)]
pub struct Extracted {
    pub text: String,
    /// How many slides; None for a document.
    pub slides: Option<usize>,
}

/// The text of a .docx or .pptx; `kind` is the extension in lower case.
pub fn extract(kind: &str, file: impl Read + Seek) -> Result<Extracted, String> {
    let mut parts = Parts { zip: ZipArchive::new(file).map_err(|_| DAMAGED)?, left: MAX_UNPACKED };
    let found = match kind {
        "docx" => docx(&mut parts)?,
        "pptx" => pptx(&mut parts)?,
        _ => return Err("is not a Word or PowerPoint file.".into()),
    };
    if found.text.is_empty() {
        return Err(NO_TEXT.into());
    }
    Ok(found)
}

struct Parts<R> {
    zip: ZipArchive<R>,
    /// Bytes that may still be unpacked.
    left: u64,
}

impl<R: Read + Seek> Parts<R> {
    fn read(&mut self, name: &str) -> Result<String, String> {
        let part = self.zip.by_name(name).map_err(|_| DAMAGED)?;
        let mut bytes = Vec::new();
        // The size a zip states can be wrong, so what comes out is counted.
        part.take(self.left + 1).read_to_end(&mut bytes).map_err(|_| DAMAGED)?;
        self.left = self.left.checked_sub(bytes.len() as u64).ok_or(TOO_BIG)?;
        let text = String::from_utf8(bytes).map_err(|_| DAMAGED)?;
        Ok(text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text))
    }
}

fn docx<R: Read + Seek>(parts: &mut Parts<R>) -> Result<Extracted, String> {
    let text = text_of(&parts.read("word/document.xml")?)?;
    Ok(Extracted { text, slides: None })
}

fn pptx<R: Read + Seek>(parts: &mut Parts<R>) -> Result<Extracted, String> {
    let show = parts.read("ppt/presentation.xml")?;
    let links = parts.read("ppt/_rels/presentation.xml.rels")?;
    let slides = slide_parts(&show, &links)?;
    let mut out = Vec::new();
    for (i, part) in slides.iter().enumerate() {
        let text = text_of(&parts.read(part)?)?;
        if !text.is_empty() {
            out.push(format!("--- Slide {} ---\n{text}", i + 1));
        }
    }
    Ok(Extracted { text: out.join("\n\n"), slides: Some(slides.len()) })
}

/// The slides' parts in the order they are shown, which the numbers in their
/// file names don't follow once slides were moved.
fn slide_parts(show: &str, links: &str) -> Result<Vec<String>, String> {
    let mut targets = HashMap::new();
    each_start(links, |name, attrs| {
        if name == "Relationship" {
            if let (Some(id), Some(target)) = (attrs.get("Id"), attrs.get("Target")) {
                targets.insert(id.clone(), target.clone());
            }
        }
    })?;
    let mut parts = Vec::new();
    each_start(show, |name, attrs| {
        if name == "sldId" {
            // "id" is the slide's number; the link is the one with a prefix ("r:id").
            let link = attrs.iter().find(|(key, _)| key.ends_with(":id")).map(|(_, v)| v);
            if let Some(target) = link.and_then(|l| targets.get(l)) {
                parts.push(match target.strip_prefix('/') {
                    Some(from_root) => from_root.to_owned(),
                    None => format!("ppt/{target}"),
                });
            }
        }
    })?;
    Ok(parts)
}

/// Calls `f` with every element's local name and its attributes.
fn each_start(xml: &str, mut f: impl FnMut(&str, &HashMap<String, String>)) -> Result<(), String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    loop {
        match reader.read_event().map_err(|_| DAMAGED)? {
            Event::Start(e) => {
                let mut attrs = HashMap::new();
                for a in e.attributes() {
                    let a = a.map_err(|_| DAMAGED)?;
                    attrs.insert(a.key.as_ref().to_owned(), a.value.to_string());
                }
                f(e.local_name().as_ref(), &attrs);
            }
            Event::Eof => return Ok(()),
            _ => {}
        }
    }
}

/// Elements whose content is not text on the page: paragraph settings (their
/// tab stops are called `tab` too), a second version of a text box for old
/// programs, and text at the place it was moved away from.
const SKIP: &[&str] = &["pPr", "Fallback", "moveFrom"];

/// The text in a Word document's or a slide's XML: a line per paragraph, a
/// table row as `cell | cell`. Word and PowerPoint use the same names (`t`
/// text, `p` paragraph, `tr` and `tc` a table's rows and cells).
fn text_of(xml: &str) -> Result<String, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    let mut out = String::new();
    let mut skipping = 0usize;
    let mut in_text = false;
    let mut cells = 0usize;
    loop {
        match reader.read_event().map_err(|_| DAMAGED)? {
            Event::Eof => break,
            Event::Start(_) if skipping > 0 => skipping += 1,
            Event::End(_) if skipping > 0 => skipping -= 1,
            _ if skipping > 0 => {}
            Event::Start(e) => match e.local_name().as_ref() {
                name if SKIP.contains(&name) => skipping = 1,
                "t" => in_text = true,
                "tc" => cells += 1,
                "tab" => out.push('\t'),
                "br" | "cr" => out.push(if cells > 0 { ' ' } else { '\n' }),
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "p" => out.push(if cells > 0 { ' ' } else { '\n' }),
                "tc" => {
                    cells = cells.saturating_sub(1);
                    out.truncate(out.trim_end_matches(' ').len());
                    out.push_str(" | ");
                }
                "tr" => {
                    if out.ends_with(" | ") {
                        out.truncate(out.len() - 3);
                    }
                    out.push(if cells > 0 { ' ' } else { '\n' });
                }
                _ => {}
            },
            Event::Text(t) if in_text => out.push_str(&t.xml10_content()),
            Event::CData(t) if in_text => out.push_str(&t.xml10_content()),
            // "&amp;" and "&#228;" come as events of their own.
            Event::GeneralRef(r) if in_text => match r.resolve_char_ref().map_err(|_| DAMAGED)? {
                Some(c) => out.push(c),
                None => out.push_str(match r.as_ref() {
                    "amp" => "&",
                    "lt" => "<",
                    "gt" => ">",
                    "quot" => "\"",
                    "apos" => "'",
                    _ => "",
                }),
            },
            _ => {}
        }
    }
    Ok(tidy(&out))
}

/// No spaces at line ends, at most one empty line in a row, none at the ends.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut empty = 0;
    for line in text.lines().map(str::trim_end) {
        empty = if line.is_empty() { empty + 1 } else { 0 };
        if empty < 2 {
            out.push_str(line);
            out.push('\n');
        }
    }
    out.trim_matches('\n').to_owned()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    /// A zip with these parts, as Word and PowerPoint make them.
    pub fn office(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, xml) in parts {
            zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            zip.write_all(xml.as_bytes()).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    pub fn docx_with(body: &str) -> Vec<u8> {
        let xml = format!(r#"<?xml version="1.0"?><w:document xmlns:w="w"><w:body>{body}</w:body></w:document>"#);
        office(&[("word/document.xml", &xml)])
    }

    fn read_docx(body: &str) -> String {
        extract("docx", Cursor::new(docx_with(body))).unwrap().text
    }

    #[test]
    fn a_document_becomes_one_line_per_paragraph() {
        let text = read_docx(concat!(
            r#"<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>Prämie &amp; Franchise</w:t></w:r></w:p>"#,
            r#"<w:p><w:r><w:t xml:space="preserve">Sch&#228;den </w:t></w:r><w:r><w:t>&lt; 1'000</w:t><w:tab/><w:t>CHF</w:t><w:br/><w:t>neu</w:t></w:r></w:p>"#,
            r#"<w:p/><w:p/><w:p/>"#,
            r#"<w:p><w:r><w:delText>weg</w:delText><w:t>Ende</w:t></w:r></w:p>"#,
        ));
        assert_eq!(text, "Prämie & Franchise\nSchäden < 1'000\tCHF\nneu\n\nEnde");
    }

    #[test]
    fn a_table_keeps_its_rows_and_empty_cells() {
        let cell = |t: &str| format!("<w:tc><w:tcPr/><w:p><w:r><w:t>{t}</w:t></w:r></w:p></w:tc>");
        let text = read_docx(&format!(
            "<w:p><w:r><w:t>Begriffe</w:t></w:r></w:p><w:tbl><w:tr>{}{}</w:tr><w:tr>{}<w:tc><w:p/></w:tc>{}</w:tr></w:tbl>",
            cell("Regress"),
            cell("recourse"),
            cell("Prämie"),
            cell("premium"),
        ));
        assert_eq!(text, "Begriffe\nRegress | recourse\nPrämie | | premium");
    }

    #[test]
    fn a_text_box_kept_twice_is_read_once() {
        let text = read_docx(concat!(
            r#"<w:p><w:r><mc:AlternateContent xmlns:mc="mc"><mc:Choice><w:p><w:r><w:t>Merke</w:t></w:r></w:p></mc:Choice>"#,
            r#"<mc:Fallback><w:p><w:r><w:t>Merke</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:r></w:p>"#,
        ));
        assert_eq!(text, "Merke");
    }

    #[test]
    fn slides_come_in_the_order_they_are_shown() {
        let slide = |t: &str| format!(r#"<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p:sld>"#);
        let file = office(&[
            (
                "ppt/presentation.xml",
                r#"<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="257" r:id="rId9"/><p:sldId id="256" r:id="rId2"/><p:sldId id="258" r:id="rId3"/></p:sldIdLst></p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId9" Target="/ppt/slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/><Relationship Id="rId4" Target="theme/theme1.xml"/></Relationships>"#,
            ),
            ("ppt/slides/slide1.xml", &slide("zweitens")),
            ("ppt/slides/slide2.xml", &slide("erstens")),
            ("ppt/slides/slide3.xml", &slide("")),
        ]);
        let found = extract("pptx", Cursor::new(file)).unwrap();
        assert_eq!(found.slides, Some(3));
        assert_eq!(found.text, "--- Slide 1 ---\nerstens\n\n--- Slide 2 ---\nzweitens");
    }

    #[test]
    fn what_cannot_be_read_says_why() {
        let err = |kind: &str, bytes: Vec<u8>| extract(kind, Cursor::new(bytes)).unwrap_err();
        assert_eq!(err("docx", b"not a zip".to_vec()), DAMAGED);
        assert_eq!(err("docx", office(&[("other.xml", "<a/>")])), DAMAGED);
        assert_eq!(err("docx", office(&[("word/document.xml", "<a><b></a>")])), DAMAGED);
        assert_eq!(err("docx", docx_with("<w:p/>")), NO_TEXT);
    }

    #[test]
    fn a_small_file_that_unpacks_to_too_much_is_refused() {
        let file = docx_with(&" ".repeat(MAX_UNPACKED as usize + 1));
        assert!(file.len() < 1024 * 1024, "{}", file.len());
        assert_eq!(extract("docx", Cursor::new(file)).unwrap_err(), TOO_BIG);
    }

    #[test]
    fn a_files_own_entities_are_not_expanded() {
        let xml = r#"<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x "boom">]><w:document xmlns:w="w"><w:p><w:t>a&x;b</w:t></w:p></w:document>"#;
        let found = extract("docx", Cursor::new(office(&[("word/document.xml", xml)]))).unwrap();
        assert_eq!(found.text, "ab");
    }
}
