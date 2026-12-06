#include "macro/module.h"

static uint32_t previous, known, totals[2];

uint32_t macro_main(macro_v3_context *context, const macro_event *event) {
    if (event->kind != MACRO_SAMPLE) return MACRO_CONTINUE;
    if (!event->endpoint || event->endpoint > 2 || event->value > 1) return MACRO_FAIL;
    uint32_t weight;
    if (!context->services->parameter(context, 0, &weight)) return MACRO_FAIL;
    uint32_t index = event->endpoint - 1, bit = 1u << index;
    if ((known & bit) && ((previous & bit) != 0) != (event->value != 0)) {
        totals[index] += weight;
        if (!context->services->result(context, index, totals[index])) return MACRO_FAIL;
    }
    known |= bit;
    if (event->value) previous |= bit;
    else previous &= ~bit;
    return MACRO_CONTINUE;
}