#include "WWTranscript.h"
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

struct WWTranscript {
    z_stream gzip;
    uint8_t *input;
    size_t capacity;
    uint8_t output[256 * 1024];
    size_t size;
    size_t pending;
    bool final;
    bool closed;
};

WWTranscript *ww_transcript_create(void) {
    WWTranscript *reader = calloc(1, sizeof(*reader));
    if (!reader) return NULL;
    // Only gzip is accepted. zlib checks both CRC32 and ISIZE at stream end.
    if (inflateInit2(&reader->gzip, MAX_WBITS + 16) != Z_OK) {
        free(reader);
        return NULL;
    }
    return reader;
}

void ww_transcript_destroy(WWTranscript *reader) {
    if (!reader) return;
    inflateEnd(&reader->gzip);
    free(reader->input);
    free(reader);
}

// Keep an incomplete UTF-8 sequence for the next block. The platform's strict
// UTF-8 decoder validates the complete prefix, including the final block.
static size_t incomplete_suffix(const uint8_t *data, size_t size) {
    size_t start = size;
    while (start && size - start < 3 && (data[start - 1] & 0xc0) == 0x80) --start;
    if (!start) return 0;
    const uint8_t lead = data[--start];
    size_t width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return size - start < width ? size - start : 0;
}

static bool accept_packet(WWTranscript *reader, const uint8_t *bytes, size_t length, bool final) {
    if (reader->gzip.avail_in || !length || length > UINT_MAX) return false;
    if (length > reader->capacity) {
        uint8_t *input = realloc(reader->input, length);
        if (!input) return false;
        reader->input = input;
        reader->capacity = length;
    }
    // The platform buffer is borrowed for this call only. Keep at most one packet.
    memcpy(reader->input, bytes, length);
    reader->gzip.next_in = reader->input;
    reader->gzip.avail_in = (uInt)length;
    reader->final = final;
    return true;
}

bool ww_transcript_read(WWTranscript *reader, const uint8_t *bytes, size_t length, bool final) {
    if (!reader || reader->closed) return false;
    z_stream *gzip = &reader->gzip;
    if (bytes) {
        if (!accept_packet(reader, bytes, length, final)) return false;
    } else if (!gzip->avail_in) {
        return false;
    }

    memmove(reader->output, reader->output + reader->size, reader->pending);
    gzip->next_out = reader->output + reader->pending;
    gzip->avail_out = (uInt)(sizeof(reader->output) - reader->pending);
    const int status = inflate(gzip, Z_NO_FLUSH);
    if (status == Z_STREAM_END) {
        reader->closed = true;
        if (!reader->final || gzip->avail_in) return false;
    } else if (status != Z_OK || (reader->final && !gzip->avail_in)) {
        return false;
    }

    const size_t size = sizeof(reader->output) - gzip->avail_out;
    reader->pending = reader->closed ? 0 : incomplete_suffix(reader->output, size);
    reader->size = size - reader->pending;
    return true;
}

bool ww_transcript_more(const WWTranscript *reader) { return reader->gzip.avail_in != 0; }

// When a block starts inside a JSON string, these are the only bytes that
// require parsing or validation. UTF-8 continuation bytes are always >= 0x80.
bool ww_transcript_plain(const WWTranscript *reader) {
    for (size_t i = 0; i < reader->size; ++i) {
        uint8_t c = reader->output[i];
        if (c < 0x20 || c == '"' || c == '\\') return false;
    }
    return true;
}

const uint8_t *ww_transcript_data(const WWTranscript *reader) { return reader->output; }
size_t ww_transcript_size(const WWTranscript *reader) { return reader->size; }
