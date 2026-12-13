#include "module.h"
#include "cnc_axis.h"

static trajectory motion;
static drive motor;
static quadrature feedback;
static char line[48];
static unsigned length, levels, peak, invalid;
static bool overflow, alarm, controller;
static uint32_t rise, min_period, min_high, pulses;
static const module_services *serial;

static void reply(const char *text) {
    while (*text) serial->write(*text++);
}

static void number(int32_t value) {
    char digits[12];
    unsigned n = 0;
    if (value < 0) {
        serial->write('-');
        value = -value;
    }
    do {
        digits[n++] = '0' + value % 10;
        value /= 10;
    } while (value);
    while (n) serial->write(digits[--n]);
}

static void receive(uint32_t now) {
    for (unsigned i=0; i<48 && serial->writable() >= 64; ++i) {
        int ch = serial->read();
        if (ch < 0) break;
        if (ch == '?') {
            reply(alarm ? "<Alarm" : motion.moving || motion.high ||
                motion.sent != feedback.position ? "<Run" : "<Idle");
            reply("|Cmd:"); number(motion.sent);
            reply("|Enc:"); number(feedback.position);
            reply("|Peak:"); number(peak);
            reply(">\r\n");
        } else if (ch == '\n' || ch == '\r') {
            if (length || overflow) {
                line[length] = 0;
                bool ok = !overflow && !alarm && motion.sent == feedback.position &&
                    plan_line(&motion,line,now);
                reply(ok ? "ok\r\n" : "error\r\n");
                overflow = false;
                length = 0;
            }
        } else if (ch < 32 || ch > 126 || length >= sizeof(line)-1) overflow = true;
        else line[length++] = ch;
    }
}

uint32_t module_main(module_context *c, uint32_t phase) {
    const uint32_t *p = c->parameters;
    if (phase == MODULE_INIT) controller = p[0];
    if (phase != MODULE_STEP) return MODULE_OK;
    if (controller != p[0]) return MODULE_ERROR;
    uint32_t now = c->time_us;
    if (c->period_us > 5000 || c->period_us < 25) return MODULE_ERROR;
    for (unsigned i=0; i<c->edge_count; ++i) {
        const module_edge *e = &c->edges[i];
        if (e->port > 1) return MODULE_ERROR;
        levels = (levels & ~(1u << e->port)) | (e->level << e->port);
        if (controller) quadrature_sample(&feedback,levels,4);
        else if (!e->port && e->offset_us) {
            uint32_t dt = (uint32_t)e->offset_us - rise;
            if (e->level) {
                if (pulses && (!min_period || dt < min_period)) min_period = dt;
                rise = e->offset_us;
                ++pulses;
                motor.demand += (levels & 2) ? 1 : -1;
                if (motor.demand < -1000000 || motor.demand > 1000000) return MODULE_ERROR;
            } else if (pulses && (!min_high || dt < min_high)) min_high = dt;
            else if (!pulses) ++invalid;
        }
    }
    int32_t command, measured;
    if (controller) {
        serial = c->services;
        receive(now);
        c->outputs = pulse_output(&motion,now,p[2]) << 2;
        command = motion.sent;
        measured = feedback.position;
    } else {
        c->outputs = drive_output(&motor,0,now,p[1]) << 2;
        command = motor.demand;
        measured = motor.encoder;
    }
    uint32_t error = command > measured ? command - measured : measured - command;
    if (error > peak) peak = error;
    if (!alarm && error > p[3]) {
        alarm = true;
        motion.moving = false; // finish any active pulse without issuing another
        c->services->emit(1,error);
    }
    c->results[0] = command;
    c->results[1] = measured;
    c->results[2] = peak;
    c->results[3] = feedback.errors + invalid;
    c->results[4] = controller ? motion.pulses : pulses;
    c->results[5] = controller ? motion.late : min_period;
    c->results[6] = min_high;
    c->results[7] = alarm;
    return MODULE_OK;
}
