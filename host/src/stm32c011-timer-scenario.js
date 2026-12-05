export const stm32c011TimerStartStop = Object.freeze({
    id: "stm32c011-timer-start-stop-v1",
    capabilities: Object.freeze(["tim3-start-stop", "sram-mailbox"]),
    stimulus: Object.freeze({}),
    cycleLimit: 1000000,
    ready: 0x54494d33,
    observations: Object.freeze([
        ["start-readback", 1],
        ["counter-advanced", 1],
        ["stop-readback", 1],
        ["stable-stopped-read", 1],
    ]),
});