#ifndef PROBE_SAFETY_SESSION_H
#define PROBE_SAFETY_SESSION_H

#include "resource/manager.h"

typedef enum { PROBE_REPLAY, PROBE_OBSERVE, PROBE_COOPERATIVE, PROBE_ISOLATED } probe_mode;

typedef struct {
    probe_resources resources;
    uint64_t deadline_us;
    uint32_t watchdog_ms;
    probe_mode mode;
    bool stopped, loopback, dap_owned, swio_tunnel_owned;
} probe_session;

bool probe_authorize(probe_session *session, probe_mode mode, uint32_t watchdog_ms, uint64_t now);
bool probe_authorize_swd(probe_session *session, uint32_t watchdog_ms, uint64_t now);
void probe_renew(probe_session *session, uint64_t now);
void probe_release(probe_session *session);
void probe_release_preserving_resources(probe_session *session);
bool probe_deadline_reached(const probe_session *session, uint64_t now);

#endif
