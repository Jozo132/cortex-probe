import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import engine from "../../tools/cortex-emu/scripts/wcet-engine.cjs";
import wcet from "../../tools/cortex-emu/scripts/wcet.cjs";

const [elfPath, toolPrefix, assemblyPath] = process.argv.slice(2);
if (!elfPath || !toolPrefix || !assemblyPath) {
    throw new Error("Usage: node host/cli/esp01-phy-inventory.mjs FIRMWARE.elf XTENSA-TOOL-PREFIX OUTPUT.asm");
}
const elf = readFileSync(elfPath);
if (elf.readUInt16LE(18) !== 94) throw new Error("Expected an Xtensa ELF");
const parsed = wcet.parseElf32(elf);
if (!parsed) throw new Error("Expected a little-endian ELF32 image");
const { segments } = parsed;
const tool = (name, args) => execFileSync(toolPrefix + name, [...args, elfPath], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});
const assembly = tool("objdump", ["-d"]);
writeFileSync(assemblyPath, assembly);
const symbols = tool("nm", ["-n", "-S", "--defined-only"]).split("\n").flatMap(line => {
    const m = /^(\w+) (\w+) [tT] (\S+)$/.exec(line);
    return m ? [{ addr: parseInt(m[1], 16), size: parseInt(m[2], 16), name: m[3] }] : [];
});
const entries = new Map(symbols.map(symbol => [symbol.addr, symbol]));
const instructions = new Map();
for (const line of assembly.split("\n")) {
    const m = /^\s*([0-9a-f]+):\s+[0-9a-f]{4,8}\s+(\S+)\s*(.*)$/i.exec(line);
    if (m) instructions.set(parseInt(m[1], 16), { mnemonic: m[2], operands: m[3] });
}
function read(address, width) {
    const region = segments.find(seg => address >= seg.addr && address + width <= seg.addr + seg.data.length);
    return region?.data.readUIntLE(address - region.addr, width);
}
const isCode = address => address >= 0x40100000 && address < 0x40300000;
const ranges = { ranges: segments.filter(seg => isCode(seg.addr)).map(seg => ({ start: seg.addr, end: seg.addr + seg.data.length })) };
const timing = engine.normalizeTimingModel({ architecture: "xtensa", coreVariant: "lx106" });
const roots = ["wifi_set_channel", "chm_set_current_channel", "chip_v6_rf_init", "phy_bb_rx_cfg", "wDev_ProcessFiq", "lmacTxFrame", "ieee80211_sta_new_state"];
const pending = roots.map(name => {
    const symbol = symbols.find(item => item.name === name);
    if (!symbol) throw new Error(`Missing linked entry ${name}`);
    return { symbol, depth: 0 };
});
const functions = new Map();
const hex = value => "0x" + value.toString(16);
while (pending.length) {
    const { symbol, depth } = pending.shift();
    if (functions.has(symbol.addr)) continue;
    const cfg = engine.buildStaticCfg(pc => read(pc, 1) === undefined ? null : engine.decodeXtensaMeta(read, pc),
        symbol.addr, ranges, new Map(), timing, [symbol], 4096);
    const decoded = new Set([...cfg.blocks.values()].flatMap(block => block.insnPcs));
    const direct = [], indirect = [], literalCandidates = [], adjacentMmioCandidates = [], decoderDifferences = [];
    let prior;
    for (const [pc, insn] of instructions) {
        if (pc < symbol.addr || pc >= symbol.addr + symbol.size) continue;
        const target = /^([0-9a-f]+)(?:\s|$)/i.exec(insn.operands);
        if (/^call(?:0|4|8|12)$/.test(insn.mnemonic) && target) {
            const address = parseInt(target[1], 16);
            const callee = entries.get(address);
            const meta = engine.decodeXtensaMeta(read, pc);
            if (meta.kind !== "call" || meta.target !== address) decoderDifferences.push({ pc: hex(pc), expected: 'call', target: hex(address) });
            direct.push({ pc: hex(pc), address: hex(address), symbol: callee?.name ?? null,
                region: address >= 0x40000000 && address < 0x40100000 ? "ROM" : callee ? "ELF" : "unresolved" });
            if (depth < 2 && callee && isCode(address)) pending.push({ symbol: callee, depth: depth + 1 });
        } else if (/^callx(?:0|4|8|12)$/.test(insn.mnemonic) || insn.mnemonic === "jx") {
            const register = insn.operands.trim();
            const candidate = prior?.pc + 3 === pc && prior.register === register ? prior.value : undefined;
            indirect.push({ pc: hex(pc), mnemonic: insn.mnemonic, candidate: candidate === undefined ? null : hex(candidate) });
            const expected = insn.mnemonic === "jx" ? "indirect_branch" : "indirect_call";
            if (engine.decodeXtensaMeta(read, pc).kind !== expected) decoderDifferences.push({ pc: hex(pc), expected });
        } else if (insn.mnemonic === "j" || (/^b/.test(insn.mnemonic) && !/^break/.test(insn.mnemonic))) {
            const branch = /(?:^|,\s*)([0-9a-f]+)\s+</i.exec(insn.operands);
            if (branch) {
                const expected = insn.mnemonic === "j" ? "branch" : "cond_branch";
                const address = parseInt(branch[1], 16);
                const meta = engine.decodeXtensaMeta(read, pc);
                if (meta.kind !== expected || meta.target !== address) decoderDifferences.push({ pc: hex(pc), expected, target: hex(address) });
            }
        }
        const access = /^[^,]+,\s*([a-z0-9]+),\s*(0x[0-9a-f]+|\d+)$/i.exec(insn.operands);
        if (access && /^(l8ui|l16ui|l16si|l32i|s8i|s16i|s32i)(\.n)?$/.test(insn.mnemonic) &&
            prior?.isMmio && prior.pc + 3 === pc && prior.register === access[1]) {
            adjacentMmioCandidates.push({ pc: hex(pc), address: hex(prior.value + Number(access[2])), mnemonic: insn.mnemonic });
        }
        const literal = /^([a-z0-9]+),\s*([0-9a-f]+)/i.exec(insn.operands);
        prior = undefined;
        if (insn.mnemonic === "l32r" && literal) {
            const value = read(parseInt(literal[2], 16), 4);
            const isMmio = (value >= 0x60000000 && value < 0x60100000) || (value >= 0x3ff00000 && value < 0x3ff80000);
            prior = { pc, register: literal[1], value, isMmio };
            if (isMmio) {
                literalCandidates.push({ pc: hex(pc), value: hex(value) });
            }
        }
    }
    functions.set(symbol.addr, {
        name: symbol.name, address: hex(symbol.addr), bytes: symbol.size, depth,
        visitedInstructions: cfg.insnCount, instructionsInBlocks: decoded.size, loopHeaders: cfg.loopsByHeader.size,
        unknownInstructions: cfg.unknownInsns.map(i => ({ pc: hex(i.pc), kind: i.kind })),
        truncated: cfg.truncated, direct, indirect, decoderDifferences, literalCandidates, adjacentMmioCandidates,
    });
}
console.log(JSON.stringify({
    elfSha256: createHash("sha256").update(elf).digest("hex"),
    roots, directCallDepth: 2, functions: [...functions.values()],
}, null, 2));
