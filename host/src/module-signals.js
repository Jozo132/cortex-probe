// Bind an already acquired window at its reported sample rate. Refuse
// interpolation so each virtual tick refers to an actual physical sample.
export async function captureModuleInputs(probe,config) {
    const signals=config.signals.map(({name,pin})=>({name,pin}));
    const window=await probe.ioSession.capture({...config,signals});
    if (window.state!=="done" || window.samples.length!==config.count ||
        !Number.isFinite(window.sampleHz) || window.sampleHz<=0)
        throw Error("Incomplete Module input capture: "+window.state);
    const sources=Object.fromEntries(signals.map(({name,pin})=>[name,{
        samples:window.samples.map(word=>(word>>>pin)&1), sampleHz:window.sampleHz
    }]));
    return {window,sources};
}

export function connectSignals(schema,{sources={},sinks={}},periodUs) {
    if (schema.stream || schema.edges || schema.devices.length)
        throw Error("Named samples require a digital sampled Module");
    const inputs=[], outputs=[];
    const indexOf=(name,direction)=>{
        const i=schema.endpoints.indexOf(name);
        if (schema.endpointDirections[i]!==direction) throw Error("Expected "+direction+" endpoint "+name);
        return i;
    };
    for (const [name,sink] of Object.entries(sinks)) {
        if (typeof sink!=="function") throw Error("Invalid observation sink "+name);
        outputs.push([indexOf(name,"output"),sink]);
    }
    for (const [name,source] of Object.entries(sources)) {
        const index=indexOf(name,"input");
        let read;
        if (typeof source==="function") read=source;
        else if (source && Object.hasOwn(source,"samples") && !Object.hasOwn(source,"feedback")) {
            const stride=source.sampleHz===undefined?1:source.sampleHz*periodUs/1e6;
            if (!Number.isSafeInteger(stride) || stride<1) throw Error("Incompatible signal sample interval");
            const samples=Array.from(source.samples);
            read=({tick})=>samples[tick*stride];
        } else if (source && Object.hasOwn(source,"feedback") && !Object.hasOwn(source,"samples")) {
            const bit=indexOf(source.feedback,"output"), initial=source.initial;
            read=({previous})=>previous===undefined?initial:(previous>>>bit)&1;
        } else throw Error("Invalid source "+name);
        inputs.push([index,name,read]);
    }
    if (inputs.length!==schema.endpointDirections.filter(d=>d==="input").length)
        throw Error("Every input requires a signal source");
    return {
        sample(tick,timeUs,previous) {
            let mask=0;
            const context=Object.freeze({tick,timeUs,previous});
            for (const [index,name,read] of inputs) {
                const value=read(context);
                if (![0,1,true,false].includes(value)) throw Error("Invalid or missing sample for "+name+" at tick "+tick);
                mask|=Number(value)<<index;
            }
            return mask;
        },
        publish(tick,timeUs,mask) {
            for (const [index,sink] of outputs)
                if (sink({tick,timeUs,value:(mask>>>index)&1})?.then) throw Error("Observation sinks must be synchronous");
        }
    };
}
