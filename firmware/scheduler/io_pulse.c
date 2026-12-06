#include "scheduler/io_pulse.h"

probe_io_pulse_result probe_io_plan_pulse(const probe_gpio_lease *lease, const probe_io_edge *edge,
    const probe_io_pulse_request *request, uint64_t now, uint32_t minimum_lead_us,
    uint64_t run_expires_at, probe_io_pulse_window *window) {
    if (!lease || !edge || !request || !window || edge->input >= 16 || edge->at > now ||
        !request->mask || (request->levels & ~request->mask) || !request->width_us ||
        request->width_us > PROBE_IO_PULSE_MAX_US ||
        edge->at > UINT64_MAX - (uint64_t)request->delay_us - request->width_us) return PROBE_IO_PULSE_INVALID;
    const probe_session *session = lease->session;
    if (!session || lease->release_pending || lease->outputs || session->stopped || session->dap_owned ||
        session->mode != PROBE_COOPERATIVE || probe_deadline_reached(session, now) ||
        !(lease->observe_mask & (UINT32_C(1) << edge->input)) || (request->mask & ~lease->mask))
        return PROBE_IO_PULSE_DENIED;

    uint64_t assert_at = edge->at + request->delay_us;
    uint64_t release_at = assert_at + request->width_us;
    if (assert_at <= now || assert_at - now < minimum_lead_us) return PROBE_IO_PULSE_LATE;
    if (release_at > session->deadline_us || release_at > run_expires_at) return PROBE_IO_PULSE_EXPIRES;
    *window = (probe_io_pulse_window){assert_at, release_at, request->mask, request->levels};
    return PROBE_IO_PULSE_PLANNED;
}

bool probe_io_encode_pio_pulse(const probe_io_pulse_window *window, uint64_t first_cycle_at, uint32_t fifo[3]) {
    enum { ASSERT_PHASE = 8, RELEASE_PHASE = 3, PERIOD = 4 };
    if (!window || !fifo || !window->mask || (window->mask & (window->mask - 1u)) ||
        (window->levels & ~window->mask) || window->assert_at < first_cycle_at ||
        window->release_at <= window->assert_at) return false;
    uint64_t lead = window->assert_at - first_cycle_at;
    uint64_t width = window->release_at - window->assert_at;
    if (lead < ASSERT_PHASE || (lead - ASSERT_PHASE) % PERIOD || (lead - ASSERT_PHASE) / PERIOD >= UINT32_MAX ||
        width < RELEASE_PHASE || width > PROBE_IO_PULSE_MAX_US || (width - RELEASE_PHASE) % PERIOD) return false;
    fifo[0] = window->levels != 0;
    fifo[1] = (uint32_t)(width - RELEASE_PHASE) / PERIOD;
    fifo[2] = UINT32_MAX - (uint32_t)((lead - ASSERT_PHASE) / PERIOD);
    return true;
}

bool probe_io_decode_pio_edge(uint64_t first_cycle_at, uint32_t counter, uint64_t *observed_at) {
    uint64_t cycle = 6 + 4 * (uint64_t)(UINT32_MAX - counter);
    if (!observed_at || first_cycle_at > UINT64_MAX - cycle) return false;
    *observed_at = first_cycle_at + cycle;
    return true;
}