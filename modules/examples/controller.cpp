#include "module.h"

// Virtual axes in micrometres. Feed is in micrometres per minute.
struct Move { int32_t target[3]; uint32_t feed; };
static Move queue[8];
static unsigned head, count;
static int32_t position[3], planned[3];
static bool hold, relative, overflow;
static int unit = 1000;
static uint32_t feed = 600000;
static uint64_t remainder;
static char line[80];
static unsigned length;

static void text(const module_services *s, const char *p) {
    while (*p) s->write(*p++);
}
static void number(const module_services *s, int32_t v) {
    if (v < 0) { s->write('-'); v = -v; }
    char digits[12];
    unsigned n = 0;
    do { digits[n++] = '0' + v % 10; v /= 10; } while (v);
    while (n) s->write(digits[--n]);
}
static void status(const module_services *s) {
    text(s, hold ? "<Hold|MPos:" : count ? "<Run|MPos:" : "<Idle|MPos:");
    for (unsigned i = 0; i < 3; ++i) {
        int32_t v = position[i];
        if (v < 0) { s->write('-'); v = -v; }
        number(s, v / 1000);
        s->write('.');
        for (int d = 100; d; d /= 10) s->write('0' + (v / d) % 10);
        if (i < 2) s->write(',');
    }
    text(s, ">\r\n");
}

static bool parse() {
    if (length == 2 && line[0] == '$' && line[1] == 'H') {
        count = head = remainder = 0;
        hold = false;
        for (int i = 0; i < 3; ++i) position[i] = planned[i] = 0;
        return true;
    }
    Move move = {};
    for (int i = 0; i < 3; ++i) move.target[i] = planned[i];
    int scale = unit;
    uint32_t rate = feed;
    bool rel = relative, rapid = false, motion = false;
    for (unsigned i = 0; i < length;) {
        char key = line[i++];
        if (key == ' ') continue;
        bool minus = i < length && line[i] == '-';
        if (minus || (i < length && line[i] == '+')) ++i;
        int64_t value = 0, divisor = 1;
        bool point = false, digit = false;
        while (i < length) {
            char ch = line[i];
            if (ch == '.' && !point) { point = true; ++i; continue; }
            if (ch < '0' || ch > '9') break;
            if (value > 100000000 || divisor >= 1000000) return false;
            value = 10 * value + ch - '0';
            if (point) divisor *= 10;
            digit = true;
            ++i;
        }
        if (!digit) return false;
        if (minus) value = -value;
        if (key == 'G' && !point) {
            switch (value) {
                case 0: rapid = true; break;
                case 1: rapid = false; break;
                case 20: scale = 25400; break;
                case 21: scale = 1000; break;
                case 90: rel = false; break;
                case 91: rel = true; break;
                default: return false;
            }
        } else {
            value = value * scale / divisor;
            if (key == 'F') {
                if (value <= 0 || value > 100000000) return false;
                rate = value;
            } else if (key >= 'X' && key <= 'Z') {
                unsigned axis = key - 'X';
                if (rel) value += planned[axis];
                if (value < -100000000 || value > 100000000) return false;
                move.target[axis] = value;
                motion = true;
            } else return false;
        }
    }
    if (motion) {
        if (count == 8) return false;
        move.feed = rapid ? 6000000 : rate;
        queue[(head + count++) % 8] = move;
        for (int i = 0; i < 3; ++i) planned[i] = move.target[i];
    }
    relative = rel;
    unit = scale;
    feed = rate;
    return true;
}

static void advance(module_context *c) {
    if (!count || hold) return;
    const Move &move = queue[head];
    int32_t span = 0;
    for (int i = 0; i < 3; ++i) {
        int32_t delta = move.target[i] - position[i];
        if (delta < 0) delta = -delta;
        if (delta > span) span = delta;
    }
    remainder += (uint64_t)move.feed * c->parameters[0] * c->period_us;
    uint64_t step = remainder / 6000000000ULL;
    remainder %= 6000000000ULL;
    if (step >= (uint32_t)span) {
        for (int i = 0; i < 3; ++i) position[i] = move.target[i];
        head = (head + 1) % 8;
        --count;
        c->services->emit(1, count);
    } else {
        for (int i = 0; i < 3; ++i)
            position[i] += (int64_t)(move.target[i] - position[i]) * (int64_t)step / span;
    }
}

uint32_t module_main(module_context *c, uint32_t phase) {
    if (phase != MODULE_STEP) return MODULE_OK;
    if (c->period_us > 1000000) return MODULE_ERROR;
    const module_services *s = c->services;
    if (!c->connected) { length = 0; overflow = false; }
    for (int budget = 64; budget && s->writable() >= 64; --budget) {
        int ch = s->read();
        if (ch < 0) break;
        if (ch == '?') status(s);
        else if (ch == '!') hold = true;
        else if (ch == '~') hold = false;
        else if (ch == 24) {
            length = head = count = remainder = 0;
            relative = hold = overflow = false;
            unit = 1000;
            feed = 600000;
            for (int i = 0; i < 3; ++i) planned[i] = position[i];
            text(s, "reset\r\n");
        } else if (ch == '\r' || ch == '\n') {
            if (length || overflow) text(s, !overflow && parse() ? "ok\r\n" : "error:1\r\n");
            overflow = false;
            length = 0;
        } else if (length < sizeof line) line[length++] = ch;
        else overflow = true;
    }
    advance(c);
    c->results[0] = position[0];
    c->results[1] = count;
    return MODULE_OK;
}
