#include "macro/module.h"

static uint32_t count;

uint32_t macro_main(macro_v3_context *context, const macro_event *event) {
    if (event->kind == MACRO_SAMPLE || event->kind == MACRO_EDGE) {
        bool level;
        if (!context->services->level(context, event->endpoint, &level) || level != (event->value != 0)) return MACRO_FAIL;
    }
    if (event->kind == MACRO_EDGE) {
        if (!count && !context->services->result(context, 1, event->timestamp_us)) return MACRO_FAIL;
        if (count == 1 && !context->services->result(context, 2, event->timestamp_us)) return MACRO_FAIL;
        ++count;
        if (!context->services->result(context, 0, count)) return MACRO_FAIL;
    }
    return MACRO_CONTINUE;
}