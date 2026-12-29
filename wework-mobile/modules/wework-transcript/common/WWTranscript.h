#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct WWTranscript WWTranscript;

WWTranscript *ww_transcript_create(void);
void ww_transcript_destroy(WWTranscript *reader);

// Supply a gzip packet, then drain with NULL while more output is pending.
// Output belongs to the reader and is valid only until its next call.
bool ww_transcript_read(WWTranscript *reader, const uint8_t *bytes, size_t length, bool final);
bool ww_transcript_more(const WWTranscript *reader);
bool ww_transcript_plain(const WWTranscript *reader);
const uint8_t *ww_transcript_data(const WWTranscript *reader);
size_t ww_transcript_size(const WWTranscript *reader);
