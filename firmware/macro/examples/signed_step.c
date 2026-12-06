#include "macro/module.h"

uint32_t macro_main(macro_context *context, const macro_event *event) {
    if (event->kind != MACRO_SIGNED_STEP || event->endpoint != 1) return MACRO_CONTINUE;
    context->result = event->value;
    return MACRO_GENERATE_STEP;
}