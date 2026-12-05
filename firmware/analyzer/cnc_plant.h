#ifndef CORTEX_PROBE_CNC_PLANT_H
#define CORTEX_PROBE_CNC_PLANT_H

#include <stdbool.h>
#include <stdint.h>

enum { CNC_AXES = 3, CNC_PLANT_QUEUE = 32, CNC_EDGE_UNIT = 256 };

typedef enum {
    CNC_UNDISTURBED, CNC_LOAD, CNC_MISSED_STEP, CNC_STALL, CNC_DROPOUT
} cnc_disturbance;

typedef struct {
    uint32_t delay_ticks;
    uint16_t acceleration;
    uint16_t max_speed;
    uint16_t edges_per_step;
    cnc_disturbance disturbance;
    uint32_t start_tick, duration_ticks;
    uint32_t seed;
    uint8_t miss_percent;
} cnc_plant_config;

typedef struct {
    uint64_t due;
    int8_t direction;
} cnc_plant_step;

typedef struct {
    cnc_plant_config config;
    int64_t commanded, goal, shaft, encoder;
    int32_t velocity;
    uint32_t random, overruns;
    unsigned head, count, phase;
    cnc_plant_step queue[CNC_PLANT_QUEUE];
} cnc_plant_axis;

typedef struct {
    uint64_t tick;
    cnc_plant_axis axes[CNC_AXES];
} cnc_plant;

bool cnc_plant_init(cnc_plant *plant, const cnc_plant_config configs[CNC_AXES]);
bool cnc_plant_accept_step(cnc_plant *plant, unsigned axis, bool forward);
uint8_t cnc_plant_tick(cnc_plant *plant);
uint8_t cnc_plant_levels(const cnc_plant *plant);

#endif