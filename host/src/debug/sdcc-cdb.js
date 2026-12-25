/**
 * Parser for SDCC .cdb debug information files (MCS-51 / 8051).
 * Maps C function names, global variables (DATA/IDATA/XDATA/CODE), and
 * source file:line locations to target addresses for native OCD debugging.
 */

const SPACE_MAP = {
    C: "CODE",
    E: "DATA",
    F: "XDATA",
    G: "IDATA",
    I: "IDATA",
    R: "REG",
};

/**
 * @param {string} text Contents of an SDCC .cdb file
 */
export function parseSdccCdb(text) {
    const symbols = new Map();
    const functions = new Map();
    const lines = [];

    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;

        // Symbol record: S:G$<name>$<lvl>_<blk>$<scope>({<size>}...),<space>,...
        if (line.startsWith("S:G$")) {
            const m = /^S:G\$([^$]+)\$[^()]+\(\{(\d+)\}[^)]*\),([A-Z]),/.exec(line);
            if (m) {
                const [, name, sizeStr, spaceCode] = m;
                symbols.set(name, {
                    name,
                    size: Number(sizeStr),
                    space: SPACE_MAP[spaceCode] ?? spaceCode,
                    address: null,
                });
            }
            continue;
        }

        // Linker symbol address: L:G$<name>$...:<hex>
        if (line.startsWith("L:G$")) {
            const m = /^L:G\$([^$]+)\$[^:]+:([0-9a-fA-F]+)$/.exec(line);
            if (m) {
                const [, name, hex] = m;
                const address = parseInt(hex, 16);
                const sym = symbols.get(name);
                if (sym) {
                    sym.address = address;
                    if (sym.space === "CODE") functions.set(name, address);
                } else {
                    functions.set(name, address);
                }
            }
            continue;
        }

        // C source line mapping: L:C$<file>$<line>$...:<hex>
        if (line.startsWith("L:C$")) {
            const m = /^L:C\$([^$]+)\$(\d+)\$[^:]+:([0-9a-fA-F]+)$/.exec(line);
            if (m) {
                lines.push({
                    file: m[1],
                    line: Number(m[2]),
                    address: parseInt(m[3], 16),
                });
            }
        }
    }

    lines.sort((a, b) => a.address - b.address || a.line - b.line);

    return {
        symbols,
        functions,
        lines,
        addressForLine(file, lineNumber) {
            const entry = lines.find(l => l.file === file && l.line === lineNumber);
            return entry ? entry.address : null;
        },
        sourceForAddress(address) {
            let best = null;
            for (const entry of lines) {
                if (entry.address <= address) best = entry;
                else break;
            }
            return best;
        },
    };
}
