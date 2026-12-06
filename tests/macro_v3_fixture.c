#include "macro/module.h"

static uint32_t total = 7;
static uint32_t observed;

uint32_t macro_main(macro_v3_context *context, const macro_event *event) {
    uint32_t weight;
    if (!context->services->parameter(context, 0, &weight)) return MACRO_FAIL;
    if (event->kind == MACRO_BEGIN && (total != 7 || observed != 0)) return MACRO_FAIL;
    if (event->kind == MACRO_SAMPLE && event->value) {
        bool level;
        if (!context->services->level(context, event->endpoint, &level) || !level) return MACRO_FAIL;
        total += weight;
        ++observed;
    }
    if (event->kind == MACRO_END && (!context->services->result(context, 0, total) ||
                                     !context->services->result(context, 1, observed))) return MACRO_FAIL;
    return MACRO_CONTINUE;
}