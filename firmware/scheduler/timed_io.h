#ifndef PROBE_SCHEDULER_TIMED_IO_H
#define PROBE_SCHEDULER_TIMED_IO_H

#include "board/gpio_lease.h"

enum { TIMED_PULSE_OK, TIMED_PULSE_INVALID, TIMED_PULSE_LATE, TIMED_PULSE_BUSY, TIMED_PULSE_DENIED };
enum { TIMED_IO_EMPTY, TIMED_IO_EDGE, TIMED_IO_OVERFLOW, TIMED_IO_EXPIRED, TIMED_IO_MISSED, TIMED_IO_PULSE_DONE };
enum { TIMED_IO_CALLBACK_BUDGET_US = 250, TIMED_IO_OPEN_DRAIN = 0x80 };

uint16_t probe_timed_io_start(probe_session *session, const probe_gpio_io *gpio, uint8_t input, uint8_t output,
                              uint64_t deadline);
uint8_t probe_timed_io_next(uint32_t *timestamp, uint32_t *level);
bool probe_timed_io_callback_begin(void);
bool probe_timed_io_callback_end(void);
uint8_t probe_timed_io_pulse(uint32_t at, uint32_t width, uint32_t level);
bool probe_timed_io_pending(void);
void probe_timed_io_stop(void);

#endif