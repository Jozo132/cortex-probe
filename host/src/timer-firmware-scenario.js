export const timerStartStopObservations = Object.freeze([
    ["start-readback", 1],
    ["counter-advanced", 1],
    ["stop-readback", 1],
    ["stable-stopped-read", 1],
]);

export const timerStartStop = Object.freeze({
    id: "timer-start-stop-v1",
    capabilities: ["tim2-start-stop", "sram-mailbox"],
    stimulus: Object.freeze({}),
    cycleLimit: 20000,
    ready: 0x54494d32,
    observations: timerStartStopObservations,
});