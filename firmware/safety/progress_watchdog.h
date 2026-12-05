#ifndef PROBE_PROGRESS_WATCHDOG_H
#define PROBE_PROGRESS_WATCHDOG_H

#include <stdbool.h>

bool probe_watchdog_begin_drive(void);
bool probe_watchdog_progress_drive(void);
void probe_watchdog_end_drive(bool passive);

#endif