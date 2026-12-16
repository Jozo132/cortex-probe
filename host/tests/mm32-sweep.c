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

#ifdef IRQTHUMB
static void bad_irq_target(void) {
    out[1]=1;
    for(;;) {}
}

static void hard_fault_target(void) {
    unsigned ipsr;
    __asm volatile("mrs %0, ipsr":"=r"(ipsr));
    out[0]=ipsr;
    out[31]=0x1234cafe;
    __asm volatile("bkpt #0");
    for(;;) {}
}
#endif

#if defined(FLASHCAL8) || defined(FLASHCAL24) || defined(FLASHCAL48)
#define FLASH_CTRL 0x40022000u
#define FLASH_PAGE 0x08003c00u
#define FLASH_STATUS R(FLASH_CTRL+12)
#define FLASH_COMMAND R(FLASH_CTRL+16)
#define FLASH_TIMER R(0xe000e018)
#define FLASH_HALFWORD(address) (*(volatile uint16_t *)(address))
static inline __attribute__((always_inline)) unsigned ticks_since(unsigned start) {
    return (start-FLASH_TIMER)&0xffffffu;
}

static inline __attribute__((always_inline)) unsigned wait_flash(void) {
    unsigned busy=0;
    for(unsigned poll=0;poll<200000;poll++){
        if(!(FLASH_STATUS&1u)) return busy;
        busy=1;
    }
    return 2;
}

static inline __attribute__((always_inline)) unsigned execute_cycles(unsigned address) {
    unsigned start=FLASH_TIMER;
    ((void (*)(void))(address|1u))();
    return ticks_since(start);
}

static inline __attribute__((always_inline)) unsigned read_cycles(unsigned address) {
    unsigned scratch, start=FLASH_TIMER;
    __asm volatile(".rept 32\nldr %0,[%1]\n.endr":"=&l"(scratch):"l"(address):"memory");
    return ticks_since(start);
}
#endif

#ifdef FLASHKEY
static void flash_key_fault(void) {
    out[4]=3;
    out[5]=R(0x40022010);
    out[31]=0x1234cafe;
    __asm volatile("bkpt #0");
    for(;;) {}
}
#endif

void main(void) {
    __asm volatile("cpsid i");
    uint32_t s=0x2350a17, h=0x811c9dc5;
    R(0xe000e010)=0;
    R(0xe000e180)=~0u;
    R(0xe000e280)=~0u;
#if defined(FLASHCAL8) || defined(FLASHCAL24) || defined(FLASHCAL48)
    const unsigned f=FLASH_CTRL, page=FLASH_PAGE;
#if defined(FLASHCAL24) || defined(FLASHCAL48)
    R(f)=(R(f)&~7u)|1;
    unsigned clock=2;
#ifdef FLASHCAL24
    clock|=0x80; /* 48 MHz HSI, AHB divide by two. */
#endif
    R(0x40021004)=(R(0x40021004)&~0xf3u)|clock;
    for(unsigned i=0;i<1000 && (R(0x40021004)&12u)!=8u;i++) {}
#endif
    out[0]=R(0x40021004)&12u;
    out[1]=R(f);
    R(0xe000e014)=0xffffff;
    R(0xe000e018)=0;
    R(0xe000e010)=5;
    out[2]=FLASH_COMMAND;
    R(f+4)=0x45670123;
    R(f+4)=0xcdef89ab;
    out[3]=FLASH_COMMAND;
    if(!(FLASH_COMMAND&128u)){
        out[7]=0xffffff;
        for(unsigned i=0;i<512;i++){
            unsigned address=page+2*i;
            unsigned pattern=(0x5aa5u^(i*0x9e37u))&0xffffu;
            if(i<32) pattern=0xbf00;      /* NOP */
            else if(i==32) pattern=0x4770; /* BX LR */
            else if(i==40) pattern=0x2020; /* MOVS r0,#32 */
            else if(i==41) pattern=0x3801; /* SUBS r0,#1 */
            else if(i==42) pattern=0xd1fd; /* BNE to SUBS */
            else if(i==43) pattern=0x4770; /* BX LR */
            FLASH_STATUS=0x34;
            FLASH_COMMAND=1;
            unsigned start=FLASH_TIMER;
            FLASH_HALFWORD(address)=(uint16_t)pattern;
            unsigned busy=wait_flash(), elapsed=ticks_since(start);
            if(busy==2){out[30]=1;goto flash_done;}
            out[4]+=FLASH_HALFWORD(address)==pattern;
            out[5]|=FLASH_STATUS;
            out[6]+=busy;
            if(elapsed<out[7]) out[7]=elapsed;
            if(elapsed>out[8]) out[8]=elapsed;
        }
        FLASH_COMMAND=0;
        for(unsigned i=0;i<256;i++){
            unsigned address=page+4*i, pattern=R(address);
            out[9]+=R(address-0x08000000u)!=pattern;
            for(unsigned byte=0;byte<4;byte++){
                const volatile uint8_t *bytes=(const volatile uint8_t *)address;
                out[10]+=bytes[byte]!=((pattern>>(8*byte))&255u);
            }
        }
        out[11]=read_cycles(0x20000100);
        out[12]=read_cycles(page);
        if(out[4]!=512){out[30]=2;goto flash_done;}
        for(unsigned i=0;i<44;i++) FLASH_HALFWORD(0x20000680u+2*i)=FLASH_HALFWORD(page+2*i);
        out[27]=execute_cycles(0x20000680);
        out[28]=execute_cycles(page);
        out[29]=execute_cycles(0x20000680+80);
        out[30]=execute_cycles(page+80);
        FLASH_STATUS=0x34;
        FLASH_COMMAND=1;
        FLASH_HALFWORD(page)=0x1234;
        out[13]=wait_flash();
        out[14]=FLASH_STATUS;
        out[15]=FLASH_HALFWORD(page);
        FLASH_STATUS=0x34;
        FLASH_HALFWORD(page)=0;
        out[16]=wait_flash();
        out[17]=FLASH_STATUS;
        out[18]=FLASH_HALFWORD(page);
        FLASH_STATUS=0x34;
        out[25]=FLASH_STATUS;
        FLASH_COMMAND=2;
        R(f+20)=page;
        unsigned start=FLASH_TIMER;
        FLASH_COMMAND=0x42;
        out[19]=wait_flash();
        out[20]=ticks_since(start);
        out[21]=FLASH_STATUS;
        for(unsigned i=0;i<256;i++) out[22]+=R(page+4*i)!=0xffffffffu;
        FLASH_STATUS=0x20;
        out[23]=FLASH_STATUS;
        FLASH_STATUS=0;
        out[26]=FLASH_STATUS;
        FLASH_COMMAND=128;
        out[24]=FLASH_COMMAND;
    }
flash_done:;
#elif defined(FLASHKEY)
    APB=1u<<30;
    R(0x2000000c)=(unsigned)flash_key_fault|1u;
    R(0x40010000)=3;
    const unsigned f=0x40022000;
    out[0]=R(f);
    R(f)=0;
    out[1]=R(f);
    out[2]=R(f+16);
    R(f+4)=0x45670123;
    R(f+4)=0xbaadbaad;
    out[3]=R(f+16);
    R(f+4)=0x45670123;
    R(f+4)=0xcdef89ab;
    out[5]=R(f+16);
#elif defined(FLASHHALF)
    const unsigned f=0x40022000, page=0x08003c00;
    out[0]=R(f+12);
    out[1]=R(f+16);
    R(f+4)=0x45670123;
    R(f+4)=0xcdef89ab;
    out[2]=R(f+16);
    if(!(R(f+16)&128)){
        for(unsigned i=0;i<8;i++){
            unsigned address=page+146*i;
            R(f+12)=0x34;
            R(f+16)=1;
            *(volatile uint16_t *)address=(uint16_t)(0x5aa5^(i*0x1111u));
            for(unsigned n=0;n<100000 && (R(f+12)&1);n++) {}
            out[3+i]=R(f+12);
            out[11+i]=*(volatile uint16_t *)address;
        }
        R(f+12)=0x34;
        R(f+16)=2;
        R(f+20)=page;
        R(f+16)=0x42;
        for(unsigned n=0;n<100000 && (R(f+12)&1);n++) {}
        out[19]=R(f+12);
        for(unsigned i=0;i<256;i++) out[20]+=R(page+4*i)!=0xffffffffu;
        R(f+16)=128;
        out[21]=R(f+16);
    }
#elif defined(IRQLOCKUP)
    APB=1u<<30;
    R(0x2000000c)=0;
    R(0x20000040)=0;
    R(0x40010000)=3;
    R(0xe000e100)=1;
    R(0xe000e200)=1;
    __asm volatile("cpsie i\nisb":::"memory");
    for(;;) {}
#elif defined(IRQTHUMB)
    APB=1u<<30;
    R(0x2000000c)=(unsigned)hard_fault_target|1;
    R(0x20000040)=(unsigned)bad_irq_target&~1u;
    R(0x40010000)=3;
    R(0xe000e100)=1;
    R(0xe000e200)=1;
    __asm volatile("cpsie i\nisb":::"memory");
    for(;;) {}
#elif defined(CRC32)
    const unsigned crc=0x40023000;
    AHB|=1u<<6;
    out[0]=R(crc);
    out[1]=R(crc+4);
    out[2]=R(crc+8);
    out[3]=R(crc+16);
    for(unsigned i=0;i<256;i++){
        R(crc+4)=i|0x100;
        out[4]+=R(crc+4)==i;
    }
    for(unsigned i=0;i<16;i++){
        s^=s<<13; s^=s>>17; s^=s<<5;
        R(crc+16)=s;
        R(crc+8)=1;
        out[5]+=R(crc)==s;
        R(crc)=~s;
        out[6+i]=R(crc);
    }
#elif defined(EXTIRQ)
    APB=1u<<30;
    const unsigned ext=0x40010400, pending=0xe000e200, clear=0xe000e280;
    out[0]=R(ext+0);
    out[1]=R(ext+4);
    out[2]=R(ext+8);
    out[3]=R(ext+12);
    for(unsigned mode=0;mode<2;mode++){
        for(unsigned i=0;i<16;i++){
            const unsigned bit=1u<<i;
            R(ext)=mode?bit:0;
            R(clear)=~0u;
            R(ext+20)=0xffff;
            R(ext+16)=bit;
            out[4+mode]|=R(ext+20);
            out[6+mode]|=R(pending);
            out[8+mode]|=R(ext+16);
            R(ext+20)=bit;
            out[10+mode]|=R(ext+16);
        }
    }
    R(ext)=0xffff;
    R(ext+4)=0xffff;
    R(ext+8)=0x5555;
    R(ext+12)=0xaaaa;
    for(unsigned i=0;i<4;i++) out[12+i]=R(ext+4*i);
    for(unsigned i=0;i<4;i++){
        const unsigned reg=0x40010008+4*i;
        R(reg)=0x1010;
        out[16+i]=R(reg);
        R(reg)=0x0101;
        out[20+i]=R(reg);
    }
#elif defined(TIMERIRQ)
    APB=14;
    const unsigned bases[]={0x40012c00,0x40000400,0x40014000};
    for(unsigned timer=0;timer<3;timer++){
        unsigned base=bases[timer];
        for(unsigned event=0;event<8;event++){
            R(base+12)=0;
            R(base+16)=0;
            R(0xe000e280)=~0u;
            R(base+12)=1u<<event;
            R(base+20)=1u<<event;
            out[timer*8+event]=R(0xe000e200);
            if(R(base+16)&(1u<<event)) out[24+timer]|=1u<<event;
            R(base+12)=0;
            R(base+16)=0;
            (void)R(base+16);
        }
    }
#elif defined(TIMERBREAK)
    APB=4;
    const unsigned base=0x40012c00;
    for(unsigned lock=0;lock<4;lock++){
        R(0x40021010)=4;
        R(0x40021010)=0;
        R(base+68)=0x8421|(lock<<8);
        R(base+24)=0x6060;
        R(base+32)=0x0055;
        out[lock*6]=R(base+68);
        R(base+20)=128;
        out[lock*6+1]=R(base+68);
        out[lock*6+2]=R(base+16);
        R(base+68)=0xaefe;
        R(base+24)=0x7070;
        R(base+32)=0xaa;
        out[lock*6+3]=R(base+68);
        out[lock*6+4]=R(base+24);
        out[lock*6+5]=R(base+32);

    }
#elif defined(CLOCKPWR)
    const unsigned rcc=0x40021000, pwr=0x40007000;
    APB=1u<<28;
    out[0]=R(pwr);
    out[1]=R(pwr+4);
    for(unsigned i=0;i<4;i++){
        R(pwr)=i;
        out[2+i]=R(pwr);
    }
    unsigned original=R(rcc+4);
    for(unsigned i=0;i<16;i++){
        R(rcc+4)=(original&~0xff0u)|(i<<4)|((i&7)<<8);
        out[8+i]=R(rcc+4)&0xfff;
    }
    R(rcc+4)=original;
#elif defined(RANGES)
    APB=14;
    for(unsigned t=0;t<3;t++){
        unsigned b=t==0?0x40012c00:t==1?0x40000400:0x40014000;
        for(unsigned i=0;i<65536;i++){
            R(b+40)=i;
            R(b+44)=i;
            R(b+36)=i;
            R(b+52)=i;
            if(R(b+40)!=i) out[t*4]++;
            if(R(b+44)!=i) out[t*4+1]++;
            if(R(b+36)!=i) out[t*4+2]++;
            if(R(b+52)!=i) out[t*4+3]++;
        }
        out[12+t]=R(b+52);
    }
    for(unsigned i=0;i<256;i++){
        R(0x40012c44)=i;
        R(0x40012c30)=i;
        if(R(0x40012c44)!=i) out[15]++;
        if(R(0x40012c30)!=i) out[16]++;
    }
#elif defined(DIVISORS)
    APB=0x231000;
    for(unsigned i=0;i<65536;i++){
        for(unsigned j=0;j<5;j++){
            unsigned a=j==0?0x40013820:j==1?0x40004420:j==2?0x40013020:j==3?0x40005414:0x40005418;
            R(a)=i;
            unsigned v=R(a);
            out[j]|=v;
            if(v!=i) out[5+j]++;
            out[j+10]=(out[j+10]^v)*16777619;
        }
    }
    for(unsigned i=0;i<256;i++){
        R(0x40013824)=i;
        R(0x40004424)=i;
        out[15]|=R(0x40013824);
        out[16]|=R(0x40004424);
    }
#elif defined(FILTERS)
    APB=14;
    for(unsigned t=0;t<3;t++){
        unsigned b=t==0?0x40012c00:t==1?0x40000400:0x40014000;
        for(unsigned i=0;i<256;i++){
            R(b+24)=i;
            out[t]|=R(b+24);
            out[t+3]+=R(b+24)!=i;
        }
        for(unsigned i=0;i<65536;i++){
            R(b+24)=i;
            R(b+28)=i;
            out[6+t]|=R(b+24);
            out[9+t]|=R(b+28);
            out[12+t]+=R(b+24)!=i;
            out[15+t]+=R(b+28)!=i;
        }
    }
#elif defined(SEQ) || defined(SINGLE)
    APB=512;
    R(0x40012404)=0x71;
    R(0x40012468)=1;
    for(unsigned i=0;i<512;i++){
        unsigned x=i&7,y=(i>>3)&7,z=i>>6;
        R(0x4001245c)=x|(y<<4)|(z<<8);
        R(0x40012464)=2;
        R(0x40012414)=1;
#ifdef SINGLE
        R(0x40012408)=257;
#else
        R(0x40012408)=769;
#endif
        for(unsigned k=0;k<10000 && !(R(0x40012414)&1);k++) {}
        unsigned v=R(0x40012400);
        out[0]+=!!(v&0x200000);
        out[1]+=((v>>16)&15)==z;
        out[2]+=((v>>16)&15)==x;
    }
#elif defined(ONESHOT)
    APB=4;
    unsigned b=0x40012c00;
    R(b+44)=15;
    for(unsigned cms=0;cms<4;cms++) for(unsigned rep=0;rep<256;rep++){
        R(b)=0;
        R(b+48)=rep;
        R(b+20)=1;
        R(b+16)=0;
        R(b)=9|(cms<<5);
        for(unsigned n=0;n<1024 && (R(b)&1);n++) {}
        if(R(b)&1) out[cms]++;
        if(!(R(b+16)&1)) out[4+cms]++;
        if(R(b+36)!=(cms && !(rep&1)?15:0)) out[8+cms]++;
        out[12+cms]++;
    }
#elif defined(MODES)
    APB=4;
    unsigned b=0x40012c00;
    for(unsigned i=0;i<2048;i++){
        unsigned mode=i&7, cms=(i>>3)&3, dir=(i>>5)&1;
        R(b)=0;
        R(b+32)=0;
        R(b+24)=(mode<<4)|((i>>6&1)<<3);
        R(b+32)=1|((i>>7&1)<<1);
        R(b+44)=31;
        R(b+52)=(i>>8)*6;
        R(b+20)=1;
        R(b+16)=0;
        R(b)=(cms<<5)|(dir<<4)|1;
        for(volatile int j=0;j<64;j++) {}
        R(b)=0;
        if(!(i&0xe7) && (i>>8)<4) out[12+(i>>8)*4+cms]=R(b+16);
        out[30]++;
        out[mode]=(out[mode]^R(b+16))*16777619;
        out[8+cms]+=!!(R(b+16)&1);
    }
#elif defined(WAKE)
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
#if defined(UARTROUTES)
    AHB|=1u<<18;
    APB=0x30000;
    const unsigned bases[]={0x40013800,0x40004400};
    R(0x48000000)=0xbbbbbbbb;
    R(0x48000004)=(R(0x48000004)&0x0ff00000)|0xb00bbbbb;
    R(0x48000400)=(R(0x48000400)&~255u)|0xbb;
    for(unsigned step=1;step<=32;step++){
        while(out[0]!=step) {}
        R(0x40003000)=0xaaaa;
        for(unsigned i=0;i<2;i++) R(bases[i]+24)=0;
        unsigned af=(step-1)%16, repeated=af*0x11111111u;
        R(0x48000020)=repeated;
        R(0x48000024)=(R(0x48000024)&0x0ff00000)|(repeated&0xf00fffff);
        R(0x48000420)=(R(0x48000420)&~255u)|(repeated&255u);
        unsigned base=bases[(step-1)/16];
        R(base+32)=25;
        R(base+28)=48;
        R(base+24)=17;
        out[3]=step;
        while(out[0]==step){
            R(base)=0x55;
            for(volatile unsigned i=0;i<1000;i++) {}
        }
    }
    for(unsigned i=0;i<2;i++) R(bases[i]+24)=0;
#elif defined(TIMERROUTES)
    AHB|=1u<<18;
    APB=14;
    const unsigned bases[]={0x40012c00,0x40000400,0x40014000};
    R(0x48000000)=0xbbbbbbbb;
    R(0x48000004)=(R(0x48000004)&0x0ff00000)|0xb00bbbbb;
    R(0x48000400)=(R(0x48000400)&~255u)|0xbb;
    for(unsigned step=1;step<=48;step++){
        while(out[0]!=step) {}
        R(0x40003000)=0xaaaa;
        for(unsigned i=0;i<3;i++) R(bases[i])=0;
        unsigned af=(step-1)%16, repeated=af*0x11111111u;
        R(0x48000020)=repeated;
        R(0x48000024)=(R(0x48000024)&0x0ff00000)|(repeated&0xf00fffff);
        R(0x48000420)=(R(0x48000420)&~255u)|(repeated&255u);
        unsigned timer=(step-1)/16, base=bases[timer];
        R(base+40)=7;
        R(base+44)=199;
        R(base+24)=timer==2?0x60:0x6060;
        R(base+52)=20;
        if(timer!=2){
            R(base+28)=0x6060;
            R(base+56)=40;
            R(base+60)=60;
            R(base+64)=80;
        }
        R(base+32)=timer==0?0x1555:timer==1?0x1111:1;
        if(!timer) R(base+68)=0x8000;
        R(base+20)=1;
        R(base)=1;
        out[3]=step;
    }
    while(out[0]!=49) {}
    for(unsigned i=0;i<3;i++) R(bases[i])=0;
#elif defined(BLDC) || defined(DEADTIME)
    APB=4;
    // PA6 through PA10 and PA15 on AF1. Keep the two debug pins untouched.
    R(0x48000020)=(R(0x48000020)&~0xff000000u)|0x11000000;
    R(0x48000024)=(R(0x48000024)&~0xf0000fffu)|0x10000111;
    R(0x48000000)=(R(0x48000000)&~0xff000000u)|0xbb000000;
    R(0x48000004)=(R(0x48000004)&~0xf0000fffu)|0xb0000bbb;
    unsigned b=0x40012c00;
    R(b+44)=400;
    R(b+24)=0x6868;
    R(b+28)=0x68;
    R(b+32)=0x555;
#ifdef DEADTIME
    R(b+44)=1600;
    R(b+52)=800;
    R(b+32)=5;
    R(b+20)=1;
    R(b)=0x61;
    for(unsigned step=1;step<=256;step++) {
        while(out[0]!=step) {}
        R(0x40003000)=0xaaaa;
        R(b+68)=0x8000|(step-1);
        out[3]=step;
    }
    while(out[0]!=257) {}
#else
    R(b+68)=0x8010;
    R(b+20)=1;
    R(b)=0x61;
    for(unsigned step=1;step<=120;step++){
        while(out[0]!=step) {}
        R(0x40003000)=0xaaaa;
        unsigned sector=out[1],speed=out[2];
        unsigned d=speed>=160?20:20+(160-speed);
        unsigned hi=sector/2,lo=((sector+3)%6)/2;
        for(unsigned k=0;k<3;k++) R(b+52+4*k)=k==hi?200+d:k==lo?200-d:200;
        out[3]=step;
    }
    while(out[0]!=121) {}
#endif
    R(b+68)=0;
    R(b)=0;
#elif defined(RAIL)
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
#if !defined(RAIL) && !defined(BLDC) && !defined(DEADTIME) && !defined(TIMERROUTES) && !defined(UARTROUTES)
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
