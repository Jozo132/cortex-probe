#ifndef TEST_PICO_TIME_H
#define TEST_PICO_TIME_H

#include <stdint.h>
#include <stdbool.h>

typedef struct repeating_timer { bool (*callback)(struct repeating_timer *); } repeating_timer_t;
bool add_repeating_timer_us(int64_t interval, bool (*callback)(repeating_timer_t *), void *data, repeating_timer_t *timer);
bool cancel_repeating_timer(repeating_timer_t *timer);

void busy_wait_us_32(uint32_t delay);
uint64_t time_us_64(void);

#endif