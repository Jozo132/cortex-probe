import { Buffer } from "buffer";

const kinds = ["", "uart", "pwm", "spi", "spiPeripheral"];
const roles = [[], ["rx","tx"], ["out"], ["rx","tx","clock","select"], ["rx","tx","clock","select"]];
const parity = ["none","even","odd"];

function check(d, endpoints, directions, used) {
    const k = kinds.indexOf(d.kind);
    if (k < 1 || !Number.isInteger(d.rate) || !Number.isInteger(d.bits) || !Number.isInteger(d.format))
        throw Error("Invalid Module device");
    const rates = [[0,0],[1200,1000000],[20,1000000],[10000,10000000],[10000,10000000]];
    if (d.rate < rates[k][0] || d.rate > rates[k][1] || d.format < 0 ||
        (k === 1 ? d.format > 5 || d.bits < 5 || d.bits > 8 :
            k === 2 ? d.format > 1 || d.bits !== 0 : d.format > 3 || d.bits < 4 || d.bits > 16))
        throw Error("Invalid "+d.kind+" format or rate");
    for (const role of roles[k]) {
        if (role === "select" && k === 3 && d.select === undefined) continue;
        const name = d[role], index = endpoints.indexOf(name);
        const input = role === "rx" || (k === 4 && ["clock","select"].includes(role));
        if (index < 0 || used.has(name) || directions[index] !== (input ? "input" : "output"))
            throw Error("Invalid or conflicting "+d.kind+" "+role+" binding");
        used.add(name);
    }
}

export function encodeDevices(schema) {
    const devices = schema.devices ?? [], used = new Set();
    if (!Array.isArray(devices) || devices.length > 4) throw Error("Expected up to four devices");
    const data = Buffer.alloc(devices.length*16);
    const names = schema.endpoints.map(e=>e.name);
    devices.forEach((item,i)=>{
        const k = kinds.indexOf(item.kind);
        const d = {...item,bits:item.bits ?? (k===2 ? 0 : 8),format:item.format ?? 0};
        if (k===1) {
            const p = parity.indexOf(item.parity ?? "none");
            if (p<0 || ![1,2].includes(item.stopBits ?? 1)) throw Error("Invalid UART format");
            d.format = p + (item.stopBits===2 ? 3 : 0);
        }
        check(d,names,schema.endpoints.map(e=>e.direction),used);
        const offset = i*16;
        data.set([k,d.bits,d.format],offset);
        data.writeUInt32LE(d.rate,offset+4);
        for (let j=0;j<4;++j) data[offset+8+j] = j<roles[k].length ? names.indexOf(d[roles[k][j]]) : 255;
    });
    return data;
}

export function decodeDevices(data, offset, count, endpoints, directions) {
    const used = new Set();
    return Array.from({length:count},(_,i)=>{
        const p = offset+i*16, k = data[p];
        if (!k || !kinds[k] || data[p+3] || data.readUInt32LE(p+12)) throw Error("Invalid device descriptor");
        const d = {kind:kinds[k],bits:data[p+1],format:data[p+2],rate:data.readUInt32LE(p+4)};
        for (let j=0;j<4;++j) {
            const index = data[p+8+j];
            if (index===255) continue;
            if (index>=endpoints.length || !roles[k][j]) throw Error("Unknown device port");
            d[roles[k][j]] = endpoints[index];
        }
        check(d,endpoints,directions,used);
        if (k===1) Object.assign(d,{parity:parity[d.format%3],stopBits:1+Math.floor(d.format/3)});
        return d;
    });
}

export function planDevices(devices, bindings) {
    const claims = new Set();
    return devices.map(d=>{
        const pin = role => bindings[d[role]];
        let resource;
        if (d.kind === "uart") {
            const unit = p => [0,1,1,0][p>>2];
            if (!(pin("rx")&1) || (pin("tx")&1) || unit(pin("rx"))!==unit(pin("tx")))
                throw Error("UART needs odd RX and even TX on the same instance");
            resource = "uart"+unit(pin("rx"));
        } else if (d.kind === "pwm") resource = "pwm"+(pin("out")>>1);
        else {
            const unit = pin("rx") >> 3;
            ["rx","select","clock","tx"].forEach((role,i)=>{
                if (d[role] !== undefined && ((pin(role)&3)!==i || (pin(role)>>3)!==unit))
                    throw Error("Invalid SPI "+role+" for SPI"+unit);
            });
            resource = "spi"+unit;
        }
        if (claims.has(resource)) throw Error("Resource conflict on "+resource);
        claims.add(resource);
        return resource;
    });
}
