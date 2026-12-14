#include <stdint.h>
#define R(a) (*(volatile uint32_t *)(a))
#define out ((volatile uint32_t *)0x20000600)
#define APB R(0x4002101c)
#define AHB R(0x40021014)

static void irq(void) {
    unsigned n;
    __asm volatile("mrs %0, ipsr":"=r"(n));
    out[30] = (out[30]<<8) | n;
#ifdef NEST
    if(n==16){
        R(0xe000e200)=2;
        __asm volatile("isb\nnop\nnop":::"memory");
        out[30]=(out[30]<<8)|0xaa;
    }
#endif
}

void main(void) {
    __asm volatile("cpsid i");
    uint32_t s=0x2350a17, h=0x811c9dc5;
    R(0xe000e010)=0;
    R(0xe000e180)=~0u;
    R(0xe000e280)=~0u;
#if defined(CPU)
    for(unsigned i=0;i<100000;i++) {
        s^=s<<13; s^=s>>17; s^=s<<5;
        unsigned a=s;
        s^=s<<13; s^=s>>17; s^=s<<5;
        unsigned b=s;
        unsigned v[]={a+b,a-b,a*b,a^b,a&b,a|b,a<<(b&31),a>>(b&31),
            (int32_t)a>>(b&31),__builtin_bswap32(a),(int8_t)a,(int16_t)b};
        for(unsigned j=0;j<12;j++) h=(h^v[j])*16777619;
        if(i%12500==12499) out[i/12500]=h;
    }
#elif defined(FLAGS)
    for(unsigned i=0;i<65536;i++) {
        unsigned a=s, b=i&255, flags;
        s^=s<<13; s^=s>>17; s^=s<<5;
#define CHECK(op,index) do { \
        unsigned v=a; \
        __asm volatile(".syntax unified\n cmp %0,%2\n " op " %0,%2\n mrs %1,apsr\n.syntax divided" \
            :"+l"(v),"=l"(flags):"l"(b):"cc"); \
        out[index]=(out[index]^v^(flags>>28))*16777619; \
    } while(0)
        CHECK("adcs",0);
        CHECK("sbcs",1);
        CHECK("rors",2);
        CHECK("asrs",3);
        CHECK("lsls",4);
        CHECK("lsrs",5);
    }
#elif defined(SYSTICK)
    for(unsigned i=0;i<12;i++){
        R(0xe000e014)=(1u<<i)-1;
        R(0xe000e018)=0;
        R(0xe000e010)=5;
        for(volatile int j=0;j<1000;j++) {}
        R(0xe000e010)=0;
        (void)R(0xe000e018);
        out[i]=R(0xe000e010);
        out[i+12]=R(0xe000e010);
    }
#elif defined(IRQ) || defined(NEST)
    APB=1u<<30;
    for(unsigned i=0;i<32;i++) R(0x20000040+4*i)=(unsigned)irq|1;
    R(0x40010000)=3;
    for(unsigned i=0;i<16;i++) {
        R(0xe000e400)=((i&3)<<6)|((i>>2)<<14);
        out[30]=0;
        R(0xe000e100)=3;
#ifdef NEST
        R(0xe000e200)=1;
#else
        R(0xe000e200)=3;
#endif
        __asm volatile("cpsie i\nisb\nnop\nnop\ncpsid i":::"memory");
        out[i]=out[30];
    }
#elif defined(TIMER)
    APB=14;
    R(0x40021010)=14;
    R(0x40021010)=0;
    for(unsigned t=0;t<3;t++) {
        unsigned base=t==0?0x40012c00:t==1?0x40000400:0x40014000;
        for(unsigned i=0;i<8;i++) {
            R(base+16)=0;
            R(base+20)=1u<<i;
            out[t*8+i]=R(base+16);
        }
        R(base+44)=99;
        R(base+40)=3;
        R(base+20)=1;
        R(base+16)=0;
        R(base)=1;
        for(volatile int k=0;k<2000;k++) {}
        R(base)=0;
        out[24+t]=R(base+16);
        out[27+t]=R(base+36)<100;
    }
#elif defined(GPIO)
    AHB|=0x60040;
    R(0x40023008)=1;
    for(unsigned i=0;i<4096;i++) {
        s^=s<<13; s^=s>>17; s^=s<<5;
        R(0x40023000)=s;
        for(unsigned p=0;p<2;p++) {
            unsigned base=0x48000000+p*1024;
            R(base+12)=s;
            R(base+16)=s^(s>>8);
            R(base+20)=s>>16;
            out[p]=(out[p]^R(base+12))*16777619;
        }
    }
    out[2]=R(0x40023000);
    R(0x4800040c)=0;
    R(0x48000410)=~0u;
    out[3]=R(0x4800040c);
    for(unsigned i=0;i<16;i++){ R(0x4800040c)=0; R(0x48000410)=(i&3)|((i>>2)<<16); out[4+i]=R(0x4800040c); }
#elif defined(ADC)
    APB=512;
    R(0x40012404)=0x71;
    R(0x40012468)=1;
    for(unsigned i=0;i<8;i++){
        R(0x4001245c)=i;
        R(0x40012414)=1;
        R(0x40012408)=257;
        for(unsigned j=0;j<10000 && !(R(0x40012414)&1);j++) {}
        out[i]=R(0x40012414)&0xf1;
        out[8+i]=R(0x40012400)&0x2f0000;
        out[16+i]=R(0x40012408)&256;
    }
#elif defined(EVENTS)
    APB=14;
    for(unsigned t=0;t<3;t++){
        unsigned base=t==0?0x40012c00:t==1?0x40000400:0x40014000;
        for(unsigned i=0;i<256;i++){
            R(base+16)=0;
            R(base+20)=i;
            out[t]=(out[t]^R(base+16))*16777619;
        }
    }
    R(0x40012c10)=0;
    R(0x40012c14)=65536;
    out[3]=R(0x40012c10);
    for(unsigned t=0;t<3;t++){
        unsigned base=t==0?0x40012c00:t==1?0x40000400:0x40014000;
        R(base+44)=99; R(base+36)=37; R(base+20)=64;
        out[4+t]=R(base+36);
    }
#elif defined(BUS)
    APB=0x40231200;
    R(0x40021010)=APB;
    R(0x40021010)=0;
    for(unsigned i=0;i<4;i++) {
        unsigned b=i==0?0x40013800:i==1?0x40004400:i==2?0x40013000:0x40005400;
        for(unsigned j=0;j<4;j++) out[i*4+j]=R(b+8+j*4);
    }
    R(0x40012404)=0x71;
    for(unsigned i=0;i<8;i++) {
        R(0x4001240c)=1u<<i;
        out[16+i]=R(0x4001240c);
    }
    R(0x40012408)=257;
    for(unsigned i=0;i<10000 && !(R(0x40012414)&1);i++) {}
    out[24]=R(0x40012414)&1;
    out[25]=R(0x40012408)&256;
    out[26]=R(0x40012404); out[27]=R(0x40012468); out[28]=R(0x4001240c);
    out[29]=R(0x40012414);
    R(0x4001245c)=0x523; R(0x40012408)=256; for(volatile int k=0;k<2000;k++) {} out[30]=R(0x40012414)&0xf1;
#endif
    out[31]=0x1234cafe;
    __asm volatile("bkpt #0");
    for(;;) {}
}
