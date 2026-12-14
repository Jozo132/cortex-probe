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

static void wake(void) {
    out[0]++;
    R(0xe000e010)=0;
}

void main(void) {
    __asm volatile("cpsid i");
    uint32_t s=0x2350a17, h=0x811c9dc5;
    R(0xe000e010)=0;
    R(0xe000e180)=~0u;
    R(0xe000e280)=~0u;
#if defined(WAKE)
    APB=1u<<30;
    R(0x2000003c)=(unsigned)wake|1;
    R(0x40010000)=3;
    R(0xe000e014)=60000;
    R(0xe000e018)=0;
    R(0xe000e010)=7;
    __asm volatile("cpsie i\nwfi\ncpsid i":::"memory");
#elif defined(IWDG) || defined(WWDG)
    R(0x40021024)|=1u<<24;
#ifdef IWDG
    R(0x40021024)=1;
    for(volatile int i=0;i<10000;i++) {}
    R(0x40003000)=0x5555;
    R(0x40003004)=0;
    R(0x40003008)=512;
    R(0x40003000)=0xaaaa;
    R(0x40003000)=0xcccc;
#else
    APB=1u<<11;
    R(0x40002c00)=0xff;
#endif
    for(;;) {}
#elif defined(LINES)
    // Keep recovery independent of SWD during pin mux and capture.
    R(0x40021024)=1;
    for(volatile int i=0;i<10000;i++) {}
    R(0x40003000)=0x5555;
    R(0x40003004)=5;
    R(0x40003008)=4095;
    R(0x40003000)=0xaaaa;
    R(0x40003000)=0xcccc;
    AHB|=1u<<17;
#ifdef RAIL
    AHB|=1u<<18;
    APB=512;
    R(0x48000000)=0x24442244;
    R(0x48000004)=(R(0x48000004)&0x0ff00000)|0x20022444;
    R(0x48000400)=0x22;
    R(0x40012404)=0x71;
    R(0x40012468)=1;
    for(unsigned i=0;i<8;i++){
        R(0x4001245c)=i;
        for(unsigned j=0;j<2;j++){
            R(0x4800000c)=j?0x988c:0;
            R(0x4800040c)=j?3:0;
            for(volatile int k=0;k<200;k++) {}
            R(0x40012414)=1;
            R(0x40012408)=257;
            for(unsigned k=0;k<10000 && !(R(0x40012414)&1);k++) {}
            out[2*i+j]=R(0x40012400);
        }
    }
#elif defined(UART)
    APB=0x30000;
    // PA12 shares CRH and AFRH with SWDIO and SWCLK.
    R(0x48000024)=(R(0x48000024)&0xfff0ffff)|0x10000;
    R(0x48000020)=0x20;
    R(0x48000004)=(R(0x48000004)&0xfff0ffff)|0xb0000;
    R(0x48000000)=0x444444b4;
    for(unsigned i=0;i<2;i++){
        unsigned b=i?0x40004400:0x40013800;
        R(b+32)=25;
        R(b+28)=48;
        R(b+24)=17;
    }
#elif defined(SPI)
    APB=4096;
    R(0x48000020)=0;
    R(0x48000000)=0x4bb44444;
    R(0x40013020)=128;
    R(0x4001301c)=8;
    R(0x40013018)=13;
#elif defined(PWM)
    APB=2;
    R(0x48000024)=(R(0x48000024)&~15u)|4;
    R(0x48000004)=(R(0x48000004)&~15u)|11;
    R(0x40000428)=7;
    R(0x4000042c)=199;
    R(0x40000434)=50;
    R(0x40000418)=0x60;
    R(0x40000420)=1;
    R(0x40000414)=1;
    R(0x40000400)=1;
#elif defined(ADDRESS)
    // Isolated fixture only. Push-pull address attempt with no peer.
    APB=1u<<21;
    R(0x48000020)=0x33;
    R(0x48000000)=0x444444bb;
    R(0x4000546c)=0;
    R(0x40005400)=0x63;
    R(0x40005404)=0x51;
    R(0x40005414)=80;
    R(0x40005418)=80;
    R(0x4000546c)=1;
#endif
#ifndef RAIL
    for(unsigned i=0;i<300;i++){
#ifdef UART
        R(0x40013800)=0x55;
        R(0x40004400)=0x55;
#elif defined(SPI)
        R(0x40013000)=0x55;
#elif defined(ADDRESS)
        R(0x40005410)=0x255;
#endif
        for(volatile int j=0;j<1000;j++) {}
#ifdef ADDRESS
        out[0]|=R(0x40005434);
        (void)R(0x40005440);
#endif
    }
#endif
#elif defined(CPU)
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
