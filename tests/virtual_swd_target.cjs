'use strict';

const bits = (value, count) => Array.from({ length: count }, (_, index) => (value >>> index) & 1);
const parity = values => values.reduce((sum, bit) => sum ^ bit, 0);
const word = values => values.reduce((value, bit, index) => value | (bit << index), 0) >>> 0;

function swdTarget({ read32, idcode, apId }) {
    let ctrl = 0, select = 0, csw = 0, tar = 0, posted = 0;
    let recent = [], phase = 'request', response = [], payload = [], write;
    const transfers = [];
    function transaction(header) {
        const [, ap, reading, addressLow, addressHigh, check, stop, park] = header;
        if (header.length !== 8 || !header[0] || stop || !park || check !== parity(header.slice(1, 5))) return null;
        const address = (addressLow << 2) | (addressHigh << 3);
        const bank = select & 0xf0;
        const entry = { request: word(header), ap, reading, address, bank };
        transfers.push(entry);
        if (reading) {
            let value;
            if (!ap) value = [idcode, ctrl, select, posted][address / 4];
            else {
                value = posted;
                if (bank === 0xf0 && address === 12) posted = apId;
                else if (!bank && address === 12) {
                    entry.targetAddress = tar;
                    posted = read32(tar);
                    if (posted === undefined) return { ack: 4 };
                    entry.targetValue = posted;
                    if ((csw & 0x30) === 0x10) tar = ((tar & ~1023) | ((tar + 4) & 1023)) >>> 0;
                } else if (!bank && address === 0) posted = csw;
                else if (!bank && address === 4) posted = tar;
                else return { ack: 4 };
            }
            entry.value = value;
            return { ack: 1, value };
        }
        if ((!ap && address !== 12) || (ap && !bank && (address === 0 || address === 4))) {
            return { ack: 1, write(value) {
                entry.value = value;
                if (!ap && address === 4) ctrl = (value | ((value & 0x50000000) << 1)) >>> 0;
                if (!ap && address === 8) select = value;
                if (ap && address === 0) csw = value;
                if (ap && address === 4) tar = value;
            } };
        }
        return { ack: 4 };
    }
    function edge(hostDrives, hostBit) {
        if (phase === 'request') {
            if (hostDrives) {
                recent.push(hostBit);
                if (recent.length > 8) recent.shift();
            } else {
                const transfer = transaction(recent);
                recent = [];
                if (transfer) {
                    response = bits(transfer.ack, 3);
                    if (transfer.value !== undefined) {
                        const data = bits(transfer.value, 32);
                        response.push(...data, parity(data));
                    }
                    write = transfer.write;
                    phase = 'response';
                }
            }
        } else if (phase === 'response') {
            if (hostDrives) throw new Error('SWD contention during target response');
            response.shift();
            if (!response.length) phase = 'turnaround';
        } else if (phase === 'turnaround') {
            if (hostDrives) throw new Error('SWD host drove target-to-host turnaround');
            phase = write ? 'write' : 'request';
        } else if (phase === 'write') {
            if (!hostDrives) throw new Error('SWD host released write payload');
            payload.push(hostBit);
            if (payload.length === 33) {
                const check = payload.pop();
                if (check !== parity(payload)) throw new Error('SWD host write parity');
                write(word(payload));
                payload = [];
                phase = 'request';
            }
        }
        return phase === 'response' ? response[0] : null;
    }
    return { edge, transfers };
}

module.exports = { swdTarget };