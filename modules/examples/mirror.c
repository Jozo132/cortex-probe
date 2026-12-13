#include <stddef.h>
#include "module.h"
#include "cnc_axis.h"

static trajectory motion;
static drive motor;
static quadrature feedback;
static char line[48];
static unsigned length, levels, peak, invalid;
static bool overflow, alarm, controller;
static uint32_t rise, min_period, min_high, pulses, sent_bytes;
static uint32_t stamps[1024];
static const module_services *serial;
static uint32_t *train;
static unsigned planned, previous_rise, width, sent_before, queued;
static int32_t delivered;
static int direction;
static bool playing;

// Invert the quintic at half-count crossings. Split preparation across
// ticks, so the callback budget is independent of the block length.
static bool generate(const module_services *s, unsigned requested_width, unsigned budget) {
    if (!motion.moving) return true;
    unsigned dir = motion.positive ? 2 : 0;
    unsigned distance = motion.positive ? motion.goal-motion.origin : motion.origin-motion.goal;
    if (playing) {
        unsigned pending = s->pending();
        if (pending > 2*distance+1) return false;
        unsigned reached = (2*distance+1-pending)/2;
        motion.sent = motion.origin + (motion.positive ? (int)reached : -(int)reached);
        motion.pulses = sent_before + reached;
        if (!pending) playing = motion.moving = false;
        return true;
    }
    if (!train) {
        train = s->reserve();
        if (!train) return true;
        planned = previous_rise = 0;
        width = requested_width;
        sent_before = motion.pulses;
    }
    while (budget-- && planned < distance) {
        unsigned ideal = crossing_us(planned, distance, motion.duration);
        unsigned earliest = previous_rise + (planned ? 2*width : width);
        unsigned rise_at = ideal < earliest ? earliest : ideal;
        if (rise_at > ideal) {
            unsigned due = (distance * profile_q16(rise_at,motion.duration) + 32768) >> 16;
            if (due > planned+1+motion.late) motion.late = due-planned-1;
        }
        train[2*planned] = module_pair(dir,rise_at-previous_rise-(planned ? width : 0));
        train[2*planned+1] = module_pair(dir|1,width);
        previous_rise = rise_at;
        ++planned;
    }
    if (planned == distance) {
        train[2*distance] = module_pair(dir,width);
        train = NULL;
        playing = s->submit(2*distance+1);
        return playing;
    }
    return true;
}

// The model can advance several counts per dispatch. Preserve every
// intermediate Gray state. Only credit transitions acknowledged by PIO.
static bool encode_motor(module_context *c) {
    const module_services *s = c->services;
    unsigned pending = s->pending();
    if (pending > queued) return false;
    delivered += direction * (int)(queued - pending);
    queued = pending;
    if (pending) return true;
    int target = (motor.position + (motor.position < 0 ? -500 : 500)) / 1000;
    int delta = target - delivered;
    if (!delta) return true;
    direction = delta > 0 ? 1 : -1;
    unsigned count = delta > 0 ? delta : -delta;
    if (count > c->period_us) count = c->period_us;
    if (count > MODULE_STREAM_WORDS) count = MODULE_STREAM_WORDS;
    uint32_t *words = s->reserve();
    if (!words) return true;
    unsigned interval = c->period_us / count;
    for (unsigned i=0; i<count; ++i)
        words[i] = module_pair(quadrature_code(delivered + direction*(int)(i+1)),interval);
    queued = count;
    return s->submit(count);
}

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
    if (phase == MODULE_INIT) {
        if (!(c->services->features & MODULE_STREAM)) return MODULE_ERROR;
        controller = p[0];
    }
    if (phase != MODULE_STEP) return MODULE_OK;
    if (controller != p[0]) return MODULE_ERROR;
    uint32_t now = c->time_us;
    if (c->period_us > 5000 || c->period_us < 25) return MODULE_ERROR;
    do {
        for (unsigned i=0; i<c->edge_count; ++i) {
            const module_edge *e = &c->edges[i];
            if (e->port > 1) return MODULE_ERROR;
            levels = (levels & ~(1u << e->port)) | (e->level << e->port);
            if (controller) quadrature_sample(&feedback,levels,4);
            else if (!e->port && e->offset_us) {
                uint32_t dt = (uint32_t)e->offset_us - rise;
                if (e->level) {
                    if (pulses && (!min_period || dt < min_period)) min_period = dt;
                    if (pulses < 1024) stamps[pulses] = c->edge_ticks[i];
                    rise = e->offset_us;
                    ++pulses;
                    // Integrate up to the captured edge before applying demand.
                    if ((int32_t)(rise-motor.last) >= 100) drive_output(&motor,0,rise,p[1]);
                    motor.demand += (levels & 2) ? 1 : -1;
                    if (motor.demand < -1000000 || motor.demand > 1000000) return MODULE_ERROR;
                } else if (pulses && (!min_high || dt < min_high)) min_high = dt;
                else if (!pulses) ++invalid;
            }
        }
        if (c->edge_count < MODULE_STREAM_BATCH) break;
        if (!c->services->drain()) return MODULE_ERROR;
    } while (true);
    int32_t command, measured;
    if (controller) {
        serial = c->services;
        bool active = motion.moving;
        receive(now);
        // Keep line parsing and inversion out of the same dispatch.
        if (active && !generate(serial,p[2],c->period_us < 200 ? 2 : 8)) return MODULE_ERROR;
        command = motion.sent;
        measured = feedback.position;
    } else {
        if ((int32_t)(c->stream_us-motor.last)>0) drive_output(&motor,0,c->stream_us,p[1]);
        if (!encode_motor(c)) return MODULE_ERROR;
        command = motor.demand;
        measured = delivered;
        // Transfer qualification evidence outside the capture burst.
        // Never block the servo on a disconnected or backpressured VCP.
        if (c->connected && (uint32_t)(c->stream_us-rise)>2000) {
            unsigned bytes = pulses < 1024 ? pulses*4 : sizeof stamps;
            for (unsigned i=0; i<16 && sent_bytes<bytes; ++i) {
                if (!c->services->write(((const uint8_t *)stamps)[sent_bytes])) break;
                ++sent_bytes;
            }
        }
    }
    uint32_t error = command > measured ? command - measured : measured - command;
    if (error > peak) peak = error;
    if (!alarm && error > p[3]) {
        alarm = true;
        if (controller) serial->cancel(motion.positive ? 2 : 0);
        motion.moving = false;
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
