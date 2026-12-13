#include "module.h"
#include "logical.h"

static step_decoder command;
static regulator loop;
static int32_t velocity, position, encoder;

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    const uint32_t *p = c->parameters;
    if (!module_step_dir_read(c,(module_pair_ports){0,1},&command,p[5],p[6],p[7])) return MODULE_ERROR;
    if (command.position < -1000000 || command.position > 1000000) return MODULE_ERROR;
    // Q10 counts and counts/tick. The encoder drains one edge per tick.
    int32_t target = (int32_t)command.position * 1024;
    int32_t error = target - position;
    int32_t force = pid_step(&loop, error, p[0], 0, p[1], 1000000);
    int32_t accel = (force - (int32_t)p[2] * velocity - (int32_t)p[3]) / (int32_t)p[4];
    velocity = clamp32((int64_t)velocity + accel, -4096, 4096);
    position = clamp32((int64_t)position + velocity, -1024000000, 1024000000);
    int32_t goal = position / 1024;
    encoder += (goal > encoder) - (goal < encoder);
    if (!module_encoder_position(c,(module_pair_ports){2,3},encoder)) return MODULE_ERROR;
    c->results[0] = encoder;
    c->results[1] = (int32_t)command.position - encoder;
    c->results[2] = goal - encoder;
    c->results[3] = command.errors;
    if (c->results[2]) c->services->emit(1, c->results[2]);
    return MODULE_OK;
}
