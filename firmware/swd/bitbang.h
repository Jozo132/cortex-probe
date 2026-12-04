#ifndef PROBE_SWD_BITBANG_H
#define PROBE_SWD_BITBANG_H

#include "transfer.h"

typedef struct {
    void *context;
    bool (*clock)(void *context, bool high);
    bool (*data)(void *context, bool high);
    bool (*direction)(void *context, bool output);
    bool (*sample)(void *context, bool *high);
    void (*delay)(void *context);
    void (*release)(void *context);
} probe_swd_bitbang_io;

typedef struct {
    const probe_swd_bitbang_io *io;
    bool target_drives, data_output;
} probe_swd_bitbang;

bool probe_swd_bitbang_init(probe_swd_bitbang *state, const probe_swd_bitbang_io *io, probe_swd_backend *backend);

#endif