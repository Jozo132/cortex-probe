CROSS ?= arm-none-eabi-
CC := $(CROSS)gcc
OBJCOPY := $(CROSS)objcopy
OUT_DIR ?= /tmp/cortex-probe-cnc
SOURCE := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
LINKER := $(SOURCE)../experiments/downstream-sram.ld
CFLAGS := -std=c11 -mcpu=cortex-m3 -mthumb -Os -ffreestanding -fno-builtin \
	-fno-unwind-tables -fno-asynchronous-unwind-tables -Wall -Wextra -Werror -pedantic

.PHONY: all
all: $(OUT_DIR)/cnc.bin

$(OUT_DIR)/cnc.elf: $(SOURCE)main.c $(SOURCE)controller.c $(SOURCE)controller.h $(LINKER)
	@mkdir -p "$(OUT_DIR)"
	$(CC) $(CFLAGS) -nostdlib -Wl,--gc-sections -T "$(LINKER)" -o "$@" $(filter %.c,$^) -lgcc

$(OUT_DIR)/cnc.bin: $(OUT_DIR)/cnc.elf
	$(OBJCOPY) -O binary --gap-fill 0 "$<" "$@"