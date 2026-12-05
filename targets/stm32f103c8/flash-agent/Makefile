CROSS ?= arm-none-eabi-
CC := $(CROSS)gcc
OBJCOPY := $(CROSS)objcopy
NM := $(CROSS)nm
HOST_CC ?= cc
OUT_DIR ?= /tmp/cortex-probe-stm32-flash-agent
LINKER_SCRIPT := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))stm32f103c8-flash-agent.ld
CFLAGS := -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin \
	-fno-unwind-tables -fno-asynchronous-unwind-tables -fdata-sections -ffunction-sections \
	-Wall -Wextra -Werror -pedantic

.PHONY: all clean test

all: $(OUT_DIR)/agent.bin

$(OUT_DIR)/main.o: main.c agent.h
	@mkdir -p "$(OUT_DIR)"
	$(CC) $(CFLAGS) -c "$<" -o "$@"

$(OUT_DIR)/agent.elf: $(OUT_DIR)/main.o $(LINKER_SCRIPT)
	$(CC) -mcpu=cortex-m3 -mthumb -nostdlib -Wl,--gc-sections -Wl,-Map,"$(OUT_DIR)/agent.map" \
		-T "$(LINKER_SCRIPT)" -o "$@" "$<"
	@$(NM) -n "$@" | grep -Eq ' [Tt] Agent_Reset_Handler$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_vector_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_entry$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_return_trap$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_bss_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_bss_end$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_stack_top$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_result_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_flash_payload_start$$'
	@$(NM) -n "$@" | grep -Eq ' [A-Za-z] _agent_flash_payload_end$$'

$(OUT_DIR)/agent.bin: $(OUT_DIR)/agent.elf
	$(OBJCOPY) -O binary --gap-fill 0 "$<" "$@"

test:
	@mkdir -p "$(OUT_DIR)/tests"
	$(HOST_CC) -std=c11 -DF103_FLASH_AGENT_TEST -I. -Wall -Wextra -Werror -pedantic \
		main.c test_agent.c -o "$(OUT_DIR)/tests/test_agent"
	"$(OUT_DIR)/tests/test_agent"

clean:
	rm -f "$(OUT_DIR)/agent.elf" "$(OUT_DIR)/agent.bin" "$(OUT_DIR)/agent.map" \
		"$(OUT_DIR)/main.o" "$(OUT_DIR)/tests/test_agent"