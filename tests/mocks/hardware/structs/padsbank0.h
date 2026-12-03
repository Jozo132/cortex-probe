#ifndef TEST_PADSBANK0_H
#define TEST_PADSBANK0_H

#include <stdint.h>
typedef struct { uint32_t io[30]; } test_pads_bank;
extern test_pads_bank *pads_bank0_hw;
#define PADS_BANK0_GPIO0_PUE_BITS (1u << 0)
#define PADS_BANK0_GPIO0_PDE_BITS (1u << 1)
#define PADS_BANK0_GPIO0_IE_BITS (1u << 2)
#define PADS_BANK0_GPIO0_ISO_BITS (1u << 3)
#define PADS_BANK0_GPIO0_OD_BITS (1u << 4)

#endif