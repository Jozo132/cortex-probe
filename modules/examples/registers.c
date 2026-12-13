#include "module.h"

// Two-byte binary protocol. MSB selects write. Register 0 is read-only.
static uint8_t regs[128], address;
static bool pending;
uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    const module_services *s = c->services;
    if (!c->connected) pending = false;
    regs[0] = c->parameters[0];
    for (unsigned i = 0; i < 32 && s->available() && s->writable() >= 2; ++i) {
        uint8_t byte = s->read();
        if (!pending) address = byte;
        else {
            uint8_t index = address & 127;
            bool denied = !index && (address & 128);
            if (index && (address & 128)) {
                regs[index] = byte;
                s->emit(index, byte);
            }
            s->write(denied);
            s->write(regs[index]);
        }
        pending = !pending;
    }
    return MODULE_OK;
}
