#ifndef PROBE_BENCH_STORE_H
#define PROBE_BENCH_STORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { BENCH_STORE_PAGE = 256, BENCH_STORE_SECTOR = 4096, BENCH_STORE_RECORDS = 64,
       BENCH_STORE_MODULE = 1, BENCH_STORE_CONFIG = 2 };

typedef struct {
    void *context;
    bool (*read)(void *, uint32_t, void *, size_t);
    bool (*erase)(void *, uint32_t, size_t);
    bool (*program)(void *, uint32_t, const void *, size_t);
    uint32_t bank[2], bank_size, module_quota, config_quota;
    bool writable;
} bench_store;

typedef struct {
    char name[16];
    uint32_t kind, offset, size, crc;
} bench_record;

typedef struct {
    bench_record records[BENCH_STORE_RECORDS];
    uint8_t page[BENCH_STORE_PAGE], verify[BENCH_STORE_PAGE];
    uint32_t generation, count;
    unsigned current;
} bench_workspace;

typedef enum { BENCH_OK, BENCH_EMPTY, BENCH_INVALID, BENCH_IO, BENCH_FULL, BENCH_DENIED, BENCH_NOT_FOUND } bench_result;

typedef struct {
    const bench_store *store;
    uint32_t marker;
    char serial[16];
} bench_ownership;

bench_result bench_store_scan(const bench_store *store, bench_workspace *workspace);
bench_result bench_store_read(const bench_store *store, bench_workspace *workspace, uint32_t kind,
                              const char *name, uint32_t offset, void *data, size_t size);
bench_result bench_store_replace(const bench_store *store, bench_workspace *workspace, uint32_t kind,
                                 const char *name, const uint8_t *data, size_t size);
bench_result bench_owned(const bench_ownership *ownership, uint8_t page[BENCH_STORE_PAGE]);
bench_result bench_provision(const bench_ownership *ownership, const uint8_t evidence[32],
                             uint8_t page[BENCH_STORE_PAGE], uint8_t verify[BENCH_STORE_PAGE]);
const bench_store *probe_bench_board_store(void);
bench_result probe_bench_board_provision(const uint8_t evidence[32]);

#endif