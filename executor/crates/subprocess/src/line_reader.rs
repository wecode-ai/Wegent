//! Preserve partial subprocess output when an awaiting protocol read is cancelled.
use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

const MAX_RETAINED_PENDING_CAPACITY: usize = 64 * 1024;

pub struct LineReader<R> {
    reader: R,
    pending: Vec<u8>,
    maximum: Option<usize>,
}

impl<R: AsyncBufRead + Unpin> LineReader<R> {
    pub fn new(reader: R) -> Self {
        Self {
            reader,
            pending: Vec::new(),
            maximum: None,
        }
    }

    pub fn with_limit(reader: R, maximum: usize) -> Self {
        Self {
            reader,
            pending: Vec::new(),
            maximum: Some(maximum),
        }
    }

    /// Like `read_line`, retaining partial UTF-8 and newline bytes across cancellation.
    pub async fn read_line(&mut self, output: &mut String) -> io::Result<usize> {
        if let Some(limit) = self.maximum {
            return self.read_bounded_line(output, limit).await;
        }
        self.reader.read_until(b'\n', &mut self.pending).await?;
        self.finish_line(output)
    }

    pub async fn read_bounded_line(
        &mut self,
        output: &mut String,
        max_bytes: usize,
    ) -> io::Result<usize> {
        let max_bytes = self
            .maximum
            .map_or(max_bytes, |maximum| maximum.min(max_bytes));
        loop {
            let input = self.reader.fill_buf().await?;
            if input.is_empty() {
                break;
            }
            let newline = input.iter().position(|byte| *byte == b'\n');
            let count = newline.map_or(input.len(), |index| index + 1);
            if self.pending.len().saturating_add(count) > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "subprocess line exceeds limit",
                ));
            }
            self.pending.extend_from_slice(&input[..count]);
            self.reader.consume(count);
            if newline.is_some() {
                break;
            }
        }
        self.finish_line(output)
    }

    fn finish_line(&mut self, output: &mut String) -> io::Result<usize> {
        let text = std::str::from_utf8(&self.pending)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        output.push_str(text);
        let count = self.pending.len();
        self.pending.clear();
        if self.pending.capacity() > MAX_RETAINED_PENDING_CAPACITY {
            self.pending = Vec::new();
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        task::{Context, Poll, Waker},
    };
    use tokio::io::{AsyncWriteExt, BufReader};

    #[test]
    fn cancelled_reads_preserve_partial_json_and_split_utf8() {
        let mut context = Context::from_waker(Waker::noop());
        let (input, mut output) = tokio::io::duplex(128);
        let mut reader = LineReader::new(BufReader::new(input));
        let mut line = String::new();
        let prefix = b"{\"goal\":\"\xe7";
        assert!(matches!(
            Box::pin(output.write_all(prefix))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(()))
        ));
        let mut interrupted = Box::pin(reader.read_line(&mut line));
        assert!(interrupted.as_mut().poll(&mut context).is_pending());
        drop(interrupted);
        assert!(line.is_empty());
        let suffix = b"\xad\x89\"}\n";
        assert!(matches!(
            Box::pin(output.write_all(suffix))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(()))
        ));
        assert!(
            matches!(Box::pin(reader.read_line(&mut line)).as_mut().poll(&mut context), Poll::Ready(Ok(count)) if count == prefix.len() + suffix.len())
        );
        assert_eq!(line, "{\"goal\":\"等\"}\n");
    }

    #[test]
    fn eof_preserves_unterminated_output_and_appends_to_the_callers_buffer() {
        let mut reader = LineReader::new(std::io::Cursor::new(b"last line"));
        let mut context = Context::from_waker(Waker::noop());
        let mut line = String::from("prefix:");
        assert!(matches!(
            Box::pin(reader.read_line(&mut line))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(9))
        ));
        assert_eq!(line, "prefix:last line");
        assert!(matches!(
            Box::pin(reader.read_line(&mut line))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(0))
        ));
    }

    #[test]
    fn bounded_lines_reject_unterminated_overflow_and_reset_after_each_line() {
        let mut context = Context::from_waker(Waker::noop());
        let mut reader = LineReader::with_limit(std::io::Cursor::new(b"one\ntwo\n"), 4);
        let mut line = String::new();
        for _ in 0..2 {
            assert!(matches!(
                Box::pin(reader.read_line(&mut line))
                    .as_mut()
                    .poll(&mut context),
                Poll::Ready(Ok(4))
            ));
        }
        assert_eq!(line, "one\ntwo\n");
        let mut reader = LineReader::with_limit(std::io::Cursor::new(b"12345"), 4);
        assert!(matches!(
            Box::pin(reader.read_line(&mut String::new())).as_mut().poll(&mut context),
            Poll::Ready(Err(error)) if error.kind() == io::ErrorKind::InvalidData
        ));
        assert!(reader.pending.len() <= 4);
    }

    #[test]
    fn bounded_read_rejects_before_copying_over_the_limit() {
        let mut reader = LineReader::new(std::io::Cursor::new(b"oversized\n"));
        let mut context = Context::from_waker(Waker::noop());
        let mut line = String::new();
        assert!(matches!(
            Box::pin(reader.read_bounded_line(&mut line, 5)).as_mut().poll(&mut context),
            Poll::Ready(Err(error)) if error.kind() == io::ErrorKind::InvalidData
        ));
        assert!(line.is_empty());
        assert!(reader.pending.is_empty());
    }

    #[test]
    fn large_line_releases_oversized_pending_buffer_capacity() {
        let mut context = Context::from_waker(Waker::noop());
        let mut payload = vec![b'x'; MAX_RETAINED_PENDING_CAPACITY * 4];
        payload.push(b'\n');
        payload.extend_from_slice(b"{\"ok\":true}\n");
        let mut reader = LineReader::new(std::io::Cursor::new(payload));
        let mut line = String::new();
        assert!(matches!(
            Box::pin(reader.read_line(&mut line))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(count)) if count == MAX_RETAINED_PENDING_CAPACITY * 4 + 1
        ));
        assert!(
            reader.pending.capacity() <= MAX_RETAINED_PENDING_CAPACITY,
            "pending capacity {} must drop below threshold {}",
            reader.pending.capacity(),
            MAX_RETAINED_PENDING_CAPACITY
        );
        line.clear();
        assert!(matches!(
            Box::pin(reader.read_line(&mut line))
                .as_mut()
                .poll(&mut context),
            Poll::Ready(Ok(12))
        ));
        assert_eq!(line, "{\"ok\":true}\n");
        assert!(reader.pending.capacity() <= MAX_RETAINED_PENDING_CAPACITY);
    }
}
