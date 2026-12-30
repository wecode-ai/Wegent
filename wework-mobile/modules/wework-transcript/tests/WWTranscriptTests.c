// Build with: cc tests/WWTranscriptTests.c common/WWTranscript.c -lz -o /tmp/ww-transcript-tests
#include "../common/WWTranscript.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

enum { BLOCK = 256 * 1024, LENGTH = 4 * BLOCK + 1 };

static size_t make_gzip(const uint8_t *plain, uint8_t *gzip) {
    z_stream stream = {0};
    assert(deflateInit2(&stream, Z_BEST_SPEED, Z_DEFLATED, MAX_WBITS + 16,
                        8, Z_DEFAULT_STRATEGY) == Z_OK);
    stream.next_in = (Bytef *)plain;
    stream.avail_in = LENGTH;
    stream.next_out = gzip;
    stream.avail_out = LENGTH;
    assert(deflate(&stream, Z_FINISH) == Z_STREAM_END);
    assert(deflateEnd(&stream) == Z_OK);
    return stream.total_out;
}

static void check_page(const uint8_t *gzip, size_t length, const uint8_t *plain, size_t step) {
    WWTranscript *reader = ww_transcript_create();
    assert(reader);
    size_t cursor = 0;
    for (size_t offset = 0; offset < length; offset += step) {
        const size_t count = length - offset < step ? length - offset : step;
        const bool final = offset + count == length;
        assert(ww_transcript_read(reader, gzip + offset, count, final));
        for (;;) {
            size_t size = ww_transcript_size(reader);
            assert(size <= BLOCK && cursor + size <= LENGTH);
            assert(!memcmp(plain + cursor, ww_transcript_data(reader), size));
            const bool escaped = memchr(plain + cursor, '"', size)
                || memchr(plain + cursor, '\\', size) || memchr(plain + cursor, '\n', size);
            assert(ww_transcript_plain(reader) == !escaped);
            cursor += size;
            assert(cursor == LENGTH || (plain[cursor] & 0xc0) != 0x80);
            if (!ww_transcript_more(reader)) break;
            assert(ww_transcript_read(reader, NULL, 0, final));
        }
    }
    assert(cursor == LENGTH);
    assert(!ww_transcript_read(reader, gzip, length, true));
    ww_transcript_destroy(reader);
}

static void reject(const uint8_t *gzip, size_t size, bool final) {
    WWTranscript *reader = ww_transcript_create();
    assert(reader);
    bool ok = ww_transcript_read(reader, gzip, size, final);
    while (ok && ww_transcript_more(reader)) ok = ww_transcript_read(reader, NULL, 0, final);
    assert(!ok);
    ww_transcript_destroy(reader);
}

int main(void) {
    uint8_t *plain = malloc(LENGTH), *gzip = malloc(LENGTH);
    assert(plain && gzip);
    memset(plain, 'a', LENGTH);
    plain[BLOCK + 25] = '"';
    plain[2 * BLOCK + 25] = '\\';
    plain[3 * BLOCK + 25] = '\n';
    // Force a four-byte code point across each possible internal output boundary.
    for (size_t split = 1; split <= 3; ++split) {
        memset(plain + BLOCK - 3, 'a', 6);
        memcpy(plain + BLOCK - split, "\xf0\x9f\x93\xa6", 4);
        size_t size = make_gzip(plain, gzip);
        check_page(gzip, size, plain, size);
        check_page(gzip, size, plain, 1);
        for (size_t tail = 1; tail <= 8; ++tail) {
            check_page(gzip, size, plain, size - tail);
            reject(gzip, size - tail, true);
            gzip[size - tail] ^= 1;
            reject(gzip, size, true);
            gzip[size - tail] ^= 1;
        }
        reject(gzip, size, false);
        gzip[size] = 0;
        reject(gzip, size + 1, true);
        WWTranscript *cancelled = ww_transcript_create();
        assert(ww_transcript_read(cancelled, gzip, size, true) && ww_transcript_more(cancelled));
        ww_transcript_destroy(cancelled);
    }
    free(plain);
    free(gzip);
    return 0;
}
