#pragma once
#include <stdint.h>

// Called on the guest owner thread with the native receipt for an unpublished import.
int ww_runtime_remove_import(const char *destination, uint64_t inode);

// Called on the guest owner thread before starting any guest process.
int ww_runtime_clean_catalogs(void);
