#include "macro/module.h"

uint32_t macro_main(macro_context *context, const macro_event *event) {
    if (event->kind == MACRO_EDGE) {
        context->pulse_at_us = event->timestamp_us + (event->parameter == 2 ? 102 : event->parameter == 3 ? 2 :
                                                     event->parameter == 6 ? 602 : 50);
        context->pulse_width_us = event->parameter >= 6 ? 503 : 83;
        context->pulse_level = event->parameter == 8;
        if (event->parameter == 4) __asm volatile("svc #0" ::: "memory");
        if (event->parameter == 7) __asm volatile("svc #1" ::: "memory");
        return MACRO_PULSE;
    }
    if (event->kind == MACRO_MESSAGE && event->parameter == 5) __asm volatile("svc #0" ::: "memory");
    if (event->kind == MACRO_OUTPUT) context->result = event->value;
    return MACRO_CONTINUE;
}