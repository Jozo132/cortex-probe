#include "macro/module.h"

uint32_t macro_main(macro_context *context, const macro_event *event) {
    if (event->kind == MACRO_SAMPLE) {
        if (event->sample_index && context->state[0] != event->value) context->result += 2;
        context->state[0] = event->value;
    }
    return MACRO_CONTINUE;
}