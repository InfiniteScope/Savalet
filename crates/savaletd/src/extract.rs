//! Isolated local parser, invoked by the document bridge with bytes only.
//! No daemon, configuration, paths, network or model-controlled command arguments.
mod office;

pub fn run() {
    use std::io::Read;
    const MAX: u64 = 64 << 20;
    let mut data = Vec::new();
    if std::io::stdin()
        .take(MAX + 1)
        .read_to_end(&mut data)
        .is_err()
        || data.is_empty()
        || data.len() > MAX as usize
    {
        std::process::exit(2);
    }
    let result = match std::env::args().nth(2).as_deref() {
        Some("doc") => office::extract(&data, false),
        Some("ppt") => office::extract(&data, true),
        #[cfg(windows)]
        Some("ocr") => ocr(&data).ok(),
        _ => None,
    };
    match result {
        Some(text) if text.len() <= 8 << 20 => print!("{text}"),
        _ => std::process::exit(3),
    }
}

#[cfg(windows)]
fn ocr(data: &[u8]) -> windows::core::Result<String> {
    use windows::{
        Graphics::Imaging::{
            BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform,
            ColorManagementMode, ExifOrientationMode,
        },
        Media::Ocr::OcrEngine,
        Storage::Streams::{DataWriter, InMemoryRandomAccessStream},
        Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED},
    };
    // This process exits immediately after one request.
    unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(data)?;
    writer.StoreAsync()?.join()?;
    writer.DetachStream()?;
    stream.Seek(0)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
    let (w, h) = (decoder.PixelWidth()?, decoder.PixelHeight()?);
    if w.min(h) < 16 || u64::from(w) * u64::from(h) > 48_000_000 || w.max(h) > 16000 {
        return Ok(String::new());
    }
    let limit = OcrEngine::MaxImageDimension()?.min(2700);
    let scale = (limit as f64 / w.max(h) as f64).min(2.0);
    let transform = BitmapTransform::new()?;
    transform.SetScaledWidth((w as f64 * scale) as u32)?;
    transform.SetScaledHeight((h as f64 * scale) as u32)?;
    let image = decoder
        .GetSoftwareBitmapTransformedAsync(
            BitmapPixelFormat::Bgra8,
            BitmapAlphaMode::Ignore,
            &transform,
            ExifOrientationMode::RespectExifOrientation,
            ColorManagementMode::DoNotColorManage,
        )?
        .join()?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()?;
    let lines = engine.RecognizeAsync(&image)?.join()?.Lines()?;
    let mut output = Vec::new();
    for line in lines {
        let text = line.Text()?.to_string_lossy();
        // WinRT separates even Chinese characters with spaces. Preserve word
        // boundaries for Latin scripts and numbers, but restore CJK search terms.
        let cjk = |c: char| matches!(c, '\u{3400}'..='\u{9fff}' | '\u{3040}'..='\u{30ff}');
        let mut chars = text.chars().peekable();
        let mut row = String::new();
        let mut prev = ' ';
        while let Some(ch) = chars.next() {
            if ch == ' ' && cjk(prev) && chars.peek().is_some_and(|c| cjk(*c)) {
                continue;
            }
            row.push(ch);
            prev = ch;
        }
        if !row.trim().is_empty() {
            output.push(row);
        }
    }
    Ok(output.join("\n"))
}
