CROSS ?= arm-none-eabi-
CC := $(CROSS)gcc
OBJCOPY := $(CROSS)objcopy
NM := $(CROSS)nm
OUT_DIR ?= /tmp/cortex-probe-gpio-af-agent
AGENT_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
LINKER_SCRIPT := $(AGENT_DIR)stm32f103c8-gpio-af-agent.ld
CFLAGS := -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin \
	-fno-unwind-tables -fno-asynchronous-unwind-tables -Wall -Wextra -Werror -pedantic

.PHONY: all clean

all: $(OUT_DIR)/agent.bin

$(OUT_DIR)/main.o: $(AGENT_DIR)main.c $(AGENT_DIR)agent.h
	@mkdir -p "$(OUT_DIR)"
	$(CC) $(CFLAGS) -c "$<" -o "$@"

$(OUT_DIR)/agent.elf: $(OUT_DIR)/main.o $(LINKER_SCRIPT)
	$(CC) -mcpu=cortex-m3 -mthumb -nostdlib -Wl,--gc-sections -Wl,-Map,"$(OUT_DIR)/agent.map" \
		-T "$(LINKER_SCRIPT)" -o "$@" "$(OUT_DIR)/main.o"
	@$(NM) -n "$@" | grep -Eq ' [Tt] Agent_Reset_Handler$$'

$(OUT_DIR)/agent.bin: $(OUT_DIR)/agent.elf
	$(OBJCOPY) -O binary --gap-fill 0 "$<" "$@"

clean:
	rm -f "$(OUT_DIR)/main.o" "$(OUT_DIR)/agent.elf" "$(OUT_DIR)/agent.bin" "$(OUT_DIR)/agent.map"
