#ifndef PROBE_INTERNAL_TEST_H
#define PROBE_INTERNAL_TEST_H

#include "resource/manager.h"

uint8_t probe_internal_test(probe_resources *resources, uint8_t test, uint32_t *detail);
void probe_internal_init(void);
size_t probe_platform_report(uint8_t *data);
uint32_t probe_core_worker_busy_us(void);
#if PROBE_SYSTEM_WATCHDOG
void probe_core_worker_challenge(unsigned challenge);
bool probe_core_worker_answered(unsigned challenge);
#endif

#endif