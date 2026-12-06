#include "macro/module.h"

static uint32_t completed;

uint32_t macro_main(macro_v3_context *context, const macro_event *event) {
    uint32_t mode;
    if (!context->services->parameter(context, 0, &mode)) return MACRO_FAIL;
    if (event->kind == MACRO_BEGIN) {
        uint32_t status = context->services->pulse(context, 2, 100, 83, 0);
        if (status != MACRO_PULSE_DENIED) return MACRO_FAIL;
    } else if (event->kind == MACRO_EDGE) {
        bool level;
        if (event->endpoint != 1 || !context->services->level(context, 1, &level) || level != (event->value != 0))
            return MACRO_FAIL;
        if (context->services->pulse(context, 1, event->timestamp_us + 50, 83, 0) != MACRO_PULSE_DENIED)
            return MACRO_FAIL;
        uint32_t status = context->services->pulse(context, 2, event->timestamp_us + (mode == 2 ? 2 : 50), 83, mode == 3);
        if (!context->services->result(context, 0, status)) return MACRO_FAIL;
        if (mode == 1) __asm volatile("svc #0" ::: "memory");
    } else if (event->kind == MACRO_OUTPUT_DONE) {
        if (event->endpoint != 2 || !context->services->result(context, 1, ++completed)) return MACRO_FAIL;
    } else if (event->kind == MACRO_MESSAGE && event->value == 5) {
        __asm volatile("svc #0" ::: "memory");
    }
    return MACRO_CONTINUE;
}