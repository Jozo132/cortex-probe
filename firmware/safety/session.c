#include "session.h"

#include <string.h>

bool probe_authorize(probe_session *session, probe_mode mode, uint32_t watchdog_ms, uint64_t now) {
    if (session->stopped || mode != PROBE_OBSERVE || watchdog_ms < 250 || watchdog_ms > 30000) {
        return false;
    }
    session->mode = mode;
    session->watchdog_ms = watchdog_ms;
    probe_renew(session, now);
    return true;
}

void probe_renew(probe_session *session, uint64_t now) {
    if (session->mode == PROBE_OBSERVE) {
        session->deadline_us = now + (uint64_t)session->watchdog_ms * 1000;
    }
}

void probe_release(probe_session *session) {
    memset(&session->resources, 0, sizeof(session->resources));
    session->mode = PROBE_REPLAY;
    session->loopback = false;
    session->deadline_us = 0;
}

void probe_stop(probe_session *session) {
    probe_release(session);
    session->stopped = true;
}

bool probe_expire(probe_session *session, uint64_t now) {
    if (session->mode != PROBE_REPLAY && now >= session->deadline_us) {
        probe_release(session);
        return true;
    }
    return false;
}