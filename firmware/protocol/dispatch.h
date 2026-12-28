#ifndef PROBE_DISPATCH_H
#define PROBE_DISPATCH_H

#include "protocol/wire.h"
#include "board/gpio_lease.h"
#include "safety/session.h"
#include "scheduler/timing.h"

enum {
    CMD_INFO = 1,
    CMD_CAPABILITIES,
    CMD_SELF_TEST,
    CMD_DIAGNOSTICS,
    CMD_ECHO,
    CMD_NEGOTIATE,
    CMD_INTERNAL_TEST,
    CMD_PLATFORM_REPORT,
    CMD_CPU_ACTIVITY,
    CMD_RECOVERY_STATUS,
    CMD_GPIO_INPUT = 0x0100,
    CMD_GPIO_STATUS,
    CMD_GPIO_RECEIVE,
    CMD_GPIO_SNAPSHOT,
    CMD_GPIO_RELEASE,
    CMD_GPIO_DRIVE_BATCH,
    CMD_PINOUT_SET = 0x0120,
    CMD_PINOUT_GET,
    CMD_PINOUT_ROUTES_SET,
    CMD_PINOUT_ROUTES_GET,
    CMD_RECEIVER_POLICY_SET,
    CMD_RECEIVER_POLICY_GET,
    CMD_OPEN_DRAIN_RESET,
    CMD_FIXTURE_SET,
    CMD_FIXTURE_GET,
    CMD_AUTO_SWAP,
    CMD_OPEN_HARNESS_GRANT,
    CMD_UART_RESET,
    CMD_SAMPLE_INPUTS,
    CMD_SWD_BEGIN = 0x0400,
    CMD_SWD_SELECT,
    CMD_SWD_TRANSFER,
    CMD_SWD_STATS,
    CMD_SWD_BATCH,
    CMD_SWD_CLOCK,
    CMD_JTAG_BEGIN = 0x0410,
    CMD_JTAG_SEQUENCE,
    CMD_SWIO_BEGIN = 0x0420,
    CMD_SWIO_TRANSFER,
    CMD_RVSWD_BEGIN = 0x0450,
    CMD_RVSWD_TRANSFER,
    CMD_RVSWD_BATCH,
    CMD_ICP_BEGIN = 0x0430,
    CMD_ICP_READ,
    CMD_ICP_ERASE,
    CMD_ICP_WRITE,
    CMD_ICP_CONFIG,
    CMD_ICP_ERASE_ALL,
    CMD_OCD_BEGIN,
    CMD_OCD_STATE,
    CMD_OCD_HALT,
    CMD_OCD_STEP,
    CMD_OCD_RESUME,
    CMD_OCD_READ_REGS,
    CMD_OCD_READ_RAM,
    CMD_OCD_WRITE_RAM,
    CMD_OCD_WRITE_REG,
    CMD_OCD_READ_CODE,
    CMD_OCD_BREAKPOINT,
    CMD_OCD_BP_MASK,
    CMD_OCD_SET_PC,
    CMD_TIMING_START = 0x0500,
    CMD_TIMING_READ,
    CMD_TIMING_CANCEL,
    CMD_CAPTURE_START = 0x0600,
    CMD_CAPTURE_STATUS,
    CMD_CAPTURE_READ,
    CMD_CAPTURE_CANCEL,
    CMD_CAPTURE_PACKED_READ,
    CMD_CAPTURE_LIMITS,
    CMD_CAPTURE_RLE_READ,
    CMD_STIMULUS_START = 0x0610,
    CMD_STIMULUS_STATUS,
    CMD_STIMULUS_CANCEL,
    CMD_STIMULUS_TICKS,
    CMD_STIMULUS_LIMITS,
    CMD_STIMULUS_HOLD_LOW,
    CMD_STREAM_START = 0x0620,
    CMD_STREAM_STATUS,
    CMD_STREAM_READ,
    CMD_STREAM_CANCEL,
    CMD_CNC_START = 0x0630,
    CMD_CNC_STATUS,
    CMD_CNC_READ,
    CMD_CNC_STOP,
    CMD_MACRO_INFO = 0x0640,
    CMD_MACRO_UPLOAD,
    CMD_MACRO_COMMIT,
    CMD_MACRO_START,
    CMD_MACRO_POLL,
    CMD_MACRO_SEND,
    CMD_MACRO_STOP,
    CMD_MACRO_UNLOAD,
    CMD_MACRO_SAVE,
    CMD_MACRO_LIST_SAVED,
    CMD_MACRO_RESTORE_INACTIVE,
    CMD_MACRO_REMOVE_SAVED,
    CMD_MOTION_LINK = 0x0650,
    CMD_MOTION_ARM,
    CMD_MOTION_READ,
    CMD_MOTION_STOP,
    CMD_MOTION_UNLINK,
    CMD_MOTION_GRANT,
    CMD_MOTION_PWM_LINK,
    CMD_MOTION_PWM_UPDATE,
    CMD_MOTION_PWM_READ,
    CMD_MOTION_BRIDGE_LINK,
    CMD_MOTION_BRIDGE_READ,
    CMD_MACRO_V3_CAPS = 0x0660,
    CMD_MACRO_V3_DESCRIBE,
    CMD_MACRO_V3_START,
    CMD_MACRO_V3_RESULTS,
    CMD_MACRO_V3_EDGE_INFO,
    CMD_MODULE_PATCH,
    CMD_MODULE_EVENTS,
    CMD_MODULE_METRICS,
    CMD_MODULE_CAPS,
    CMD_MODULE_REBIND,
    CMD_MODULE_ROUTE_CAPS,
    CMD_MODULE_ROUTE_STATUS,
    CMD_MODULE_ROUTE_PREPARE,
    CMD_MODULE_ROUTE_CONTROL,
    CMD_MODULE_ROUTE_ENV,
    CMD_MODULE_ROUTE_BOUND,
    CMD_BENCH_CAPS = 0x0670,
    CMD_BENCH_LIST,
    CMD_BENCH_UPLOAD,
    CMD_BENCH_COMMIT,
    CMD_BENCH_READ,
    CMD_BENCH_RESTORE,
    CMD_BENCH_REMOVE,
    CMD_BENCH_SAVE,
    CMD_BENCH_PROVISION,
    CMD_LOOPBACK = 0x0700,
    CMD_AUTHORIZE = 0x0800,
    CMD_KEEPALIVE,
    CMD_RELEASE,
    CMD_STOP,
    CMD_RECOVER,
    CMD_BOOTSEL = 0x0a00,
    CMD_REBOOT,
    CMD_EVENT = 0x00f0
};
enum {
    STATUS_INVALID = 1,
    STATUS_VERSION,
    STATUS_UNSUPPORTED,
    STATUS_DENIED,
    STATUS_CONFLICT,
    STATUS_SWIO_NO_RESPONSE,
    STATUS_SWIO_TIMEOUT,
    STATUS_FIXTURE_STORAGE,
    STATUS_ICP_NO_RESPONSE,
    STATUS_ICP_VERIFY
};
enum { PINOUT_NAME_BYTES = 32, PINOUT_LEGACY_CHANNELS = 16, PINOUT_CHANNELS = 18,
       PINOUT_LEGACY_BYTES = PINOUT_NAME_BYTES + 2 * PINOUT_LEGACY_CHANNELS,
       PINOUT_BYTES = PINOUT_NAME_BYTES + 2 * PINOUT_CHANNELS };
enum { PROBE_DEBUG_ARM, PROBE_DEBUG_WCH, PROBE_DEBUG_NONE, PROBE_DEBUG_NUVOTON_ICP, PROBE_DEBUG_WCH_RVSWD, PROBE_DEBUG_JTAG_ONLY };
enum { PROBE_DEBUG_MASTER = 1, PROBE_DEBUG_DAP = 2, PROBE_DEBUG_ARDULINK = 4, PROBE_DEBUG_JTAG = 8 };
enum { PROBE_NO_PIN = 255, PROBE_RECEIVER_POLICY_BYTES = 6 + 16 * 48,
       PROBE_FIXTURE_V1_HEADER_BYTES = 8 + PINOUT_LEGACY_BYTES,
       PROBE_FIXTURE_HEADER_BYTES = 12 + PINOUT_BYTES,
       PROBE_FIXTURE_MAX_BYTES = PROBE_FIXTURE_HEADER_BYTES + PROBE_RECEIVER_POLICY_BYTES };

typedef struct {
    probe_session session;
    probe_timing timing;
    probe_gpio_lease gpio_lease;
    uint32_t reset_reason, reset_progress;
    bool recovery_only;
    bool runtime_pinout;
    uint32_t pinout_revision, receiver_revision;
    uint32_t pinout_mask;
    uint32_t pinout_outputs;
    uint8_t pinout_swdio, pinout_swclk, pinout_reset;
    uint8_t debug_protocol, debug_interfaces;
    uint8_t uart_tx, uart_rx;
    bool uart_enabled;
    bool auto_swap_pins, auto_swap_active;
    uint8_t pinout[PINOUT_BYTES];
    uint8_t receiver_policy[PROBE_RECEIVER_POLICY_BYTES];
    uint16_t receiver_policy_size;
    bool (*pinout_routes)(uint8_t dio, uint8_t clock, uint32_t outputs, const uint8_t *pads);
    void (*jtag_routes)(const uint8_t *pins);
    uint8_t jtag_pins[4];
    bool (*set_receiver_policy)(const uint8_t *data, size_t size, const uint8_t *pads);
    bool (*save_fixture)(const uint8_t *data, size_t size);
    const probe_gpio_io *gpio_io;
    uint16_t (*gpio_drive_batch)(probe_gpio_lease *, const probe_packet *);
    uint16_t (*stimulus_command)(probe_gpio_lease *, const probe_packet *, uint8_t *, uint32_t *);
    bool (*stimulus_active)(void);
    void (*stimulus_cancel)(void);
    uint16_t (*cnc_command)(probe_gpio_lease *, const probe_packet *, uint8_t *, uint32_t *);
    bool (*cnc_active)(void);
    bool (*macro_active)(void);
    bool (*motion_active)(void);
    uint16_t (*motion_command)(probe_session *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);
    uint16_t (*macro_command)(probe_session *, const probe_gpio_io *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);
    void (*cnc_cancel)(void);
    uint32_t bad_frames, requests, stops, expiries, button_presses;
    bool (*open_drain_reset)(uint8_t pin, bool loader);
    bool (*uart_reset)(uint8_t pin, const uint8_t *preamble, size_t count, uint16_t settle_us);
    bool (*sample_inputs)(uint32_t mask, uint32_t *levels);
    bool (*gpio_status)(uint8_t pin, uint8_t *status);
    uint8_t (*internal_test)(probe_resources *resources, uint8_t test, uint32_t *detail);
    size_t (*platform_report)(uint8_t *data);
    size_t (*cpu_activity)(uint8_t *data);
    uint16_t (*capture_command)(probe_resources *, const probe_packet *, uint8_t *, size_t, uint32_t *);
    bool (*swd_swap_active)(probe_session *, uint64_t);
    bool (*open_harness_grant)(probe_session *, uint32_t mask);
    uint16_t (*swd_command)(probe_session *, const probe_packet *, uint8_t *, uint32_t *, uint64_t);
    uint16_t (*swio_command)(probe_session *, uint8_t, const probe_packet *, uint8_t *, uint32_t *);
    uint16_t (*rvswd_command)(probe_session *, uint8_t, uint8_t, const probe_packet *, uint8_t *, uint32_t *);
    uint16_t (*icp_command)(probe_session *, uint8_t, uint8_t, uint8_t, const probe_packet *, uint8_t *, uint32_t *);
    void (*quiesce)(probe_resources *);
} probe_state;

typedef struct {
    probe_packet packet;
    uint8_t data[PROBE_MAX_PAYLOAD];
    bool self_test;
    bool enter_bootsel;
    bool reboot;
} probe_reply;

void probe_dispatch(probe_state *state, const probe_packet *request, probe_reply *reply,
                    uint64_t now);
void probe_emergency(probe_state *state);
void probe_release_state(probe_state *state);
bool probe_expire_state(probe_state *state, uint64_t now);
bool probe_fixture_restore(probe_state *state, const uint8_t *data, size_t size);

#endif
