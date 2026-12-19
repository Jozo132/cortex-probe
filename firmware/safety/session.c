#include "session.h"

#include <string.h>

bool probe_authorize(probe_session *session, probe_mode mode, uint32_t watchdog_ms, uint64_t now) {
    if (session->stopped || (session->mode != PROBE_REPLAY && session->mode != PROBE_OBSERVE) ||
        mode != PROBE_OBSERVE || watchdog_ms < 250 || watchdog_ms > 30000) {
        return false;
    }
    session->mode = mode;
    session->watchdog_ms = watchdog_ms;
    probe_renew(session, now);
    return true;
}

bool probe_authorize_swd(probe_session *session, uint32_t watchdog_ms, uint64_t now) {
    if (session->stopped || session->mode != PROBE_REPLAY || watchdog_ms < 250 || watchdog_ms > 30000) return false;
    session->mode = PROBE_COOPERATIVE;
    session->watchdog_ms = watchdog_ms;
    probe_renew(session, now);
    return true;
}

void probe_renew(probe_session *session, uint64_t now) {
    if (session->mode != PROBE_REPLAY) {
        session->deadline_us = now + (uint64_t)session->watchdog_ms * 1000;
    }
}

void probe_release_preserving_resources(probe_session *session) {
    session->mode = PROBE_REPLAY;
    session->loopback = false;
    session->dap_owned = false;
    session->swio_tunnel_owned = false;
    session->deadline_us = 0;
}

void probe_release(probe_session *session) {
    memset(&session->resources, 0, sizeof(session->resources));
    probe_release_preserving_resources(session);
}

bool probe_deadline_reached(const probe_session *session, uint64_t now) {
    return session->mode != PROBE_REPLAY && now >= session->deadline_us;
}
