#ifndef TEST_HARDWARE_TIMER_H
#define TEST_HARDWARE_TIMER_H

#include <stdbool.h>
#include <stdint.h>

typedef unsigned int uint;
typedef uint64_t absolute_time_t;
static inline absolute_time_t from_us_since_boot(uint64_t value) { return value; }
int hardware_alarm_claim_unused(bool required);
unsigned hardware_alarm_get_irq_num(uint alarm);
void hardware_alarm_unclaim(uint alarm);
void hardware_alarm_set_callback(uint alarm, void (*callback)(uint));
bool hardware_alarm_set_target(uint alarm, absolute_time_t target);
void hardware_alarm_cancel(uint alarm);

#endif