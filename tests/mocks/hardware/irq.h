#ifndef TEST_HARDWARE_IRQ_H
#define TEST_HARDWARE_IRQ_H

#include <stdint.h>

void irq_set_priority(unsigned irq, uint8_t priority);

#endif