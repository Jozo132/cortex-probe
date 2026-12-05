const guard = 0xa55aa55a;

export const dmaChannelReuse = Object.freeze({
    id: "dma-channel-reuse-v1",
    capabilities: Object.freeze(["sram-mailbox", "dma-memory-to-memory"]),
    stimulus: Object.freeze({}),
    cycleLimit: 200000,
    ready: 0x444d4131,
    observations: Object.freeze([
        ["first-destination-0", 0x10203040],
        ["first-destination-1", 0x50607080],
        ["first-destination-2", 0x90a0b0c0],
        ["first-destination-3", 0xd0e0f001],
        ["second-destination-0", 0x13579bdf],
        ["second-destination-1", 0x2468ace0],
        ["second-destination-2", 0xdeadbeef],
        ["second-destination-3", 0xc001d00d],
        ["source-1-guard-before", guard],
        ["source-1-guard-after", guard],
        ["source-2-guard-before", guard],
        ["source-2-guard-after", guard],
        ["destination-1-guard-before", guard],
        ["destination-1-guard-after", guard],
        ["destination-2-guard-before", guard],
        ["destination-2-guard-after", guard],
        ["completed-transfers", 2],
    ]),
    evidence: Object.freeze({
        physicallyBacked: Object.freeze({
            source: "evidence/stm32f103/characterization-profile-a-20261204.json.gz",
            predicates: Object.freeze(["single-copy-destination-contents", "single-copy-completion"]),
        }),
        offlineOnly: Object.freeze([
            "dma-channel-reuse-after-completion",
            "two-destination-copies",
            "source-and-destination-guard-preservation",
            "transfer-completion-count",
        ]),
    }),
});