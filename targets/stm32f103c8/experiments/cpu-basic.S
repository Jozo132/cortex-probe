.syntax unified
.cpu cortex-m3
.thumb
.section .text
.global probe_start
.thumb_func
probe_start:
    movw r4, #0x0200
    movt r4, #0x2000

    movs r0, #0
    mvns r0, r0
    adds r1, r0, #1
    mrs r2, apsr
    str r1, [r4, #4]
    str r2, [r4, #8]

    movw r0, #0xffff
    movt r0, #0x7fff
    adds r1, r0, #1
    mrs r2, apsr
    str r1, [r4, #12]
    str r2, [r4, #16]

    movw r0, #1
    movt r0, #0x8000
    lsrs r1, r0, #1
    mrs r2, apsr
    str r1, [r4, #20]
    str r2, [r4, #24]

    clz r1, r0
    rbit r2, r0
    str r1, [r4, #28]
    str r2, [r4, #32]

    movw r0, #0x80ff
    movt r0, #0x7f01
    str r0, [r4, #64]
    ldrb r1, [r4, #64]
    ldrh r2, [r4, #64]
    ldrsb r3, [r4, #64]
    str r1, [r4, #36]
    str r2, [r4, #40]
    str r3, [r4, #44]
    ldrsh r3, [r4, #64]
    str r3, [r4, #48]

    mrs r1, primask
    mrs r2, basepri
    str r1, [r4, #52]
    str r2, [r4, #56]
    movw r0, #0x5531
    movt r0, #0x4350
    dmb
    str r0, [r4]
    bkpt #0
    b .