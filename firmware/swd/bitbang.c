#include "bitbang.h"

static bool write_bit(void *context, bool bit) {
    probe_swd_bitbang *state = context;
    const probe_swd_bitbang_io *io = state->io;
    if (state->target_drives || !io->clock(io->context, false) || !io->data(io->context, bit)) return false;
    if (!state->data_output) {
        if (!io->direction(io->context, true)) return false;
        state->data_output = true;
    }
    io->delay(io->context);
    if (!io->clock(io->context, true)) return false;
    io->delay(io->context);
    return true;
}

static bool read_bit(void *context, bool *bit) {
    probe_swd_bitbang *state = context;
    const probe_swd_bitbang_io *io = state->io;
    if (!state->target_drives || !bit || !io->clock(io->context, false)) return false;
    io->delay(io->context);
    if (!io->sample(io->context, bit) || !io->clock(io->context, true)) return false;
    io->delay(io->context);
    return true;
}

static bool turnaround(void *context, bool target_drives) {
    probe_swd_bitbang *state = context;
    const probe_swd_bitbang_io *io = state->io;
    if (state->target_drives == target_drives || !io->clock(io->context, false)) return false;
    if (target_drives) {
        if (!io->direction(io->context, false)) return false;
        state->data_output = false;
    }
    io->delay(io->context);
    if (!io->clock(io->context, true)) return false;
    io->delay(io->context);
    state->target_drives = target_drives;
    return true;
}

static void release(void *context) {
    probe_swd_bitbang *state = context;
    state->io->release(state->io->context);
    state->target_drives = false;
    state->data_output = false;
}

bool probe_swd_bitbang_init(probe_swd_bitbang *state, const probe_swd_bitbang_io *io, probe_swd_backend *backend) {
    if (!state || !io || !backend || !io->clock || !io->data || !io->direction ||
        !io->sample || !io->delay || !io->release) return false;
    *state = (probe_swd_bitbang){.io = io};
    *backend = (probe_swd_backend){state, write_bit, read_bit, turnaround, release};
    return true;
}