#ifndef PROBE_MACRO_STORE_H
#define PROBE_MACRO_STORE_H

#include "macro/module.h"

enum { MACRO_STORE_PAGE = 256, MACRO_STORE_SECTOR = 4096,
       MACRO_STORE_PACKAGE = MACRO_TIMED_HEADER_SIZE + MACRO_IMAGE_LIMIT };

typedef struct {
    void *context;
    bool (*read)(void *, uint32_t, void *, size_t);
    bool (*erase)(void *, uint32_t, size_t);
    bool (*program)(void *, uint32_t, const void *, size_t);
    uint32_t slot[2], slot_size;
} macro_store;

typedef enum { MACRO_STORE_OK, MACRO_STORE_EMPTY, MACRO_STORE_IO, MACRO_STORE_INVALID } macro_store_result;

macro_store_result macro_store_load(const macro_store *store, uint8_t scratch[MACRO_STORE_PACKAGE], size_t *size);
macro_store_result macro_store_replace(const macro_store *store, const uint8_t *package, size_t size,
                                       uint8_t scratch[MACRO_STORE_PACKAGE]);
const macro_store *probe_macro_board_store(void);

#endif