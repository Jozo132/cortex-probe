#ifndef PROBE_SAFETY_SESSION_H
#define PROBE_SAFETY_SESSION_H

#include "resource/manager.h"

typedef enum { PROBE_REPLAY, PROBE_OBSERVE, PROBE_COOPERATIVE, PROBE_ISOLATED } probe_mode;

typedef struct {
    probe_resources resources;
    uint64_t deadline_us;
    uint32_t watchdog_ms;
    probe_mode mode;
    bool stopped, loopback;
} probe_session;

bool probe_authorize(probe_session *session, probe_mode mode, uint32_t watchdog_ms, uint64_t now);
void probe_renew(probe_session *session, uint64_t now);
void probe_release(probe_session *session);
void probe_stop(probe_session *session);
bool probe_expire(probe_session *session, uint64_t now);

#endif