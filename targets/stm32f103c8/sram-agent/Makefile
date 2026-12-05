CROSS ?= arm-none-eabi-
CC := $(CROSS)gcc
OBJCOPY := $(CROSS)objcopy
NM := $(CROSS)nm
AGENT_OBJECTS ?=
OUT_DIR ?= /tmp/cortex-probe-stm32-sram-agent
LINKER_SCRIPT := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))stm32f103c8-sram-agent.ld

.PHONY: all clean

all: $(OUT_DIR)/agent.bin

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
	rm -f "$(OUT_DIR)/agent.elf" "$(OUT_DIR)/agent.bin" "$(OUT_DIR)/agent.map"