CROSS ?= arm-none-eabi-
CC := $(CROSS)gcc
OBJCOPY := $(CROSS)objcopy
NM := $(CROSS)nm
OUT_DIR ?= /tmp/cortex-probe-stm32-sram-agent
AGENT_DIR := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
LINKER_SCRIPT := $(AGENT_DIR)stm32f103c8-sram-agent.ld
AGENT_OBJECTS ?= $(OUT_DIR)/main.o $(OUT_DIR)/resident-chain.o
AGENT_CFLAGS := -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin \
	-fno-unwind-tables -fno-asynchronous-unwind-tables -Wall -Wextra -Werror -pedantic

.PHONY: all motion logic carrier carrier-a2 carrier-virtual clean

all: $(OUT_DIR)/agent.bin

motion:
	$(MAKE) -f "$(AGENT_DIR)Makefile" OUT_DIR="$(OUT_DIR)/motion" AGENT_OBJECTS="$(OUT_DIR)/motion/motion.o" all

logic:
	$(MAKE) -f "$(AGENT_DIR)Makefile" OUT_DIR="$(OUT_DIR)/logic" AGENT_OBJECTS="$(OUT_DIR)/logic/logic.o" all

carrier:
	$(MAKE) -f "$(AGENT_DIR)Makefile" OUT_DIR="$(OUT_DIR)/carrier" AGENT_OBJECTS="$(OUT_DIR)/carrier/carrier.o" all

carrier-a2:
	$(MAKE) -f "$(AGENT_DIR)Makefile" OUT_DIR="$(OUT_DIR)/carrier-a2" AGENT_OBJECTS="$(OUT_DIR)/carrier-a2/carrier.o" CARRIER_FLAGS=-DCARRIER_PROFILE_A2_PB1 all

carrier-virtual:
	$(MAKE) -f "$(AGENT_DIR)Makefile" OUT_DIR="$(OUT_DIR)/carrier-virtual" AGENT_OBJECTS="$(OUT_DIR)/carrier-virtual/carrier.o" CARRIER_FLAGS=-DCARRIER_VIRTUAL_PB1 all

$(OUT_DIR)/carrier.o: private EXTRA_AGENT_FLAGS = $(CARRIER_FLAGS)

$(OUT_DIR)/%.o: $(AGENT_DIR)%.c $(AGENT_DIR)agent.h
	@mkdir -p "$(OUT_DIR)"
	$(CC) $(AGENT_CFLAGS) $(EXTRA_AGENT_FLAGS) -DSRAM_AGENT_WITH_CHAIN -c "$<" -o "$@"

$(OUT_DIR)/agent.elf: $(AGENT_OBJECTS) $(LINKER_SCRIPT)
	@test -n "$(strip $(AGENT_OBJECTS))" || { echo "Set AGENT_OBJECTS to the approved agent object files" >&2; exit 2; }
	@mkdir -p "$(OUT_DIR)"
	$(CC) -mcpu=cortex-m3 -mthumb -nostdlib -Wl,--gc-sections -Wl,-Map,"$(OUT_DIR)/agent.map" \
		-T "$(LINKER_SCRIPT)" -o "$@" $(AGENT_OBJECTS)
	@$(NM) -n "$@" | grep -Eq ' [Tt] Agent_Reset_Handler$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_vector_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_return_trap$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_bss_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_bss_end$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_stack_top$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_result_start$$'

$(OUT_DIR)/agent.bin: $(OUT_DIR)/agent.elf
	$(OBJCOPY) -O binary --gap-fill 0 "$<" "$@"

clean:
	rm -f "$(OUT_DIR)/agent.elf" "$(OUT_DIR)/agent.bin" "$(OUT_DIR)/agent.map" \
		"$(OUT_DIR)/main.o" "$(OUT_DIR)/resident-chain.o"