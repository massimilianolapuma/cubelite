//! Splits a byte stream into lines without trusting it to end them: shared
//! by the pod logs and the exec sessions.

/// One line of a stream, or a part of one that is over the splitter's cap.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Piece {
    /// The text, without its line ending; bytes that are not UTF-8 become U+FFFD.
    pub(crate) text: String,
    /// Which part of a cut line this is, from 1; `None` for a whole line.
    pub(crate) part: Option<u32>,
    /// The line goes on in the next piece.
    pub(crate) continues: bool,
}

/// Splits bytes into lines at `\n` (and a `\r` before it), whatever chunks
/// they come in. A line over `cap` bytes comes in pieces of at most `cap`,
/// cut between characters, so no more than that is ever held of one line.
#[derive(Debug)]
pub(crate) struct LineSplitter {
    cap: usize,
    pending: Vec<u8>,
    /// Pieces already given of the line being read.
    given: u32,
}

impl LineSplitter {
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            cap,
            pending: Vec::new(),
            given: 0,
        }
    }

    /// Takes bytes off the front of `input` up to the end of the next piece.
    /// `None` once `input` is empty and the line in it has not ended.
    pub(crate) fn next(&mut self, input: &mut &[u8]) -> Option<Piece> {
        loop {
            // Two bytes past the cap tell a line that ends there (`\n` or
            // `\r\n`) from one that goes on.
            let window = &input[..input.len().min(self.cap + 2 - self.pending.len())];
            let newline = memchr::memchr(b'\n', window);
            let taken = &window[..newline.unwrap_or(window.len())];
            let returned = taken.last().or(self.pending.last()) == Some(&b'\r');
            let length = self.pending.len() + taken.len() - usize::from(returned);

            if length > self.cap {
                self.pending.extend_from_slice(taken);
                *input = &input[taken.len()..];
                return Some(self.cut());
            }
            if newline.is_some() {
                *input = &input[taken.len() + 1..];
                // A line that came in one chunk is read where it is.
                if self.pending.is_empty() {
                    return Some(self.end(decode(&taken[..length])));
                }
                self.pending.extend_from_slice(taken);
                self.pending.truncate(length);
                let line = std::mem::take(&mut self.pending);
                return Some(self.end(decode(&line)));
            }
            self.pending.extend_from_slice(taken);
            *input = &input[taken.len()..];
            if input.is_empty() {
                return None;
            }
        }
    }

    /// The last line, when the stream ended without a `\n`.
    pub(crate) fn finish(&mut self) -> Option<Piece> {
        let line = std::mem::take(&mut self.pending);
        (!line.is_empty()).then(|| self.end(decode(&line)))
    }

    fn end(&mut self, text: String) -> Piece {
        let given = std::mem::take(&mut self.given);
        Piece {
            text,
            part: (given > 0).then_some(given.saturating_add(1)),
            continues: false,
        }
    }

    /// Gives the first `cap` bytes held, or up to three fewer so as not to
    /// split a character, and keeps the rest.
    fn cut(&mut self) -> Piece {
        let continuation = |at: usize| self.pending[at] & 0b1100_0000 == 0b1000_0000;
        let at = (self.cap.saturating_sub(3)..=self.cap)
            .rev()
            .find(|&at| at > 0 && !continuation(at))
            // Not UTF-8 around there: no character to keep whole.
            .unwrap_or(self.cap);
        let rest = self.pending.split_off(at);
        let text = decode(&std::mem::replace(&mut self.pending, rest));
        self.given = self.given.saturating_add(1);
        Piece {
            text,
            part: Some(self.given),
            continues: true,
        }
    }
}

fn decode(bytes: &[u8]) -> String {
    // The plain check first: the lossy one is several times slower on ASCII.
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        Err(_) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pieces of `chunks` as (text, part, continues), the last line included.
    fn split(cap: usize, chunks: &[&[u8]]) -> Vec<(String, Option<u32>, bool)> {
        let mut lines = LineSplitter::new(cap);
        let mut out = Vec::new();
        for chunk in chunks {
            let mut rest = *chunk;
            while let Some(piece) = lines.next(&mut rest) {
                assert!(piece.text.len() <= cap || piece.text.contains('\u{fffd}'));
                out.push(piece);
            }
            assert!(rest.is_empty());
            assert!(lines.pending.len() <= cap + 1, "{}", lines.pending.len());
        }
        out.extend(lines.finish());
        assert_eq!(lines.finish(), None);
        out.into_iter()
            .map(|p| (p.text, p.part, p.continues))
            .collect()
    }

    /// `bytes` in chunks of `size`.
    fn chunks(bytes: &[u8], size: usize) -> Vec<&[u8]> {
        bytes.chunks(size).collect()
    }

    fn whole(text: &str) -> (String, Option<u32>, bool) {
        (text.to_string(), None, false)
    }

    #[test]
    fn joins_chunks_and_strips_line_endings() {
        let text = b"hello\nworld\r\n\nl\rast";
        for size in 1..=text.len() {
            assert_eq!(
                split(8, &chunks(text, size)),
                [whole("hello"), whole("world"), whole(""), whole("l\rast")],
                "{size}"
            );
        }
    }

    #[test]
    fn a_line_at_the_cap_is_one_line() {
        for ending in ["\n", "\r\n", ""] {
            let text = format!("12345678{ending}");
            for size in 1..=text.len() {
                assert_eq!(
                    split(8, &chunks(text.as_bytes(), size)),
                    [whole("12345678")],
                    "{ending:?} {size}"
                );
            }
        }
    }

    #[test]
    fn a_line_over_the_cap_comes_in_numbered_parts() {
        for ending in ["\n", "\r\n"] {
            let text = format!("12345678abcdefgh9{ending}next{ending}");
            for size in 1..=text.len() {
                assert_eq!(
                    split(8, &chunks(text.as_bytes(), size)),
                    [
                        ("12345678".to_string(), Some(1), true),
                        ("abcdefgh".to_string(), Some(2), true),
                        ("9".to_string(), Some(3), false),
                        whole("next"),
                    ],
                    "{ending:?} {size}"
                );
            }
        }
    }

    #[test]
    fn a_character_is_never_cut() {
        let text = "aé€😀€é".repeat(9);
        for cap in 4..20 {
            for size in 1..9 {
                let parts = split(cap, &chunks(text.as_bytes(), size));
                let joined: String = parts.iter().map(|(text, ..)| text.as_str()).collect();
                assert_eq!(joined, text, "cap {cap}, chunks of {size}");
            }
        }
    }

    #[test]
    fn bytes_that_are_not_utf8_stay_in_the_line() {
        assert_eq!(
            split(8, &[b"a\xff b\nc\n"]),
            [whole("a\u{fffd} b"), whole("c")]
        );
        // Nothing but continuation bytes: cut at the cap, all the same.
        let parts = split(8, &[&[0x80; 20]]);
        let lengths: Vec<_> = parts.iter().map(|(t, ..)| t.chars().count()).collect();
        assert_eq!(lengths, [8, 8, 4]);
    }
}
